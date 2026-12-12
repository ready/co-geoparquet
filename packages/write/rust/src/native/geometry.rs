use std::sync::Arc;

use anyhow::{Result, bail, ensure};
use arrow_array::{
    Array, ArrayRef, BinaryArray, BinaryViewArray, FixedSizeListArray, Float64Array,
    LargeBinaryArray, LargeListArray, ListArray, StructArray, UInt8Array, builder::BinaryBuilder,
};
use arrow_buffer::{NullBuffer, OffsetBuffer, ScalarBuffer};
use arrow_schema::{DataType, Field};
use geo_traits::to_geo::{ToGeoGeometry, ToGeoPoint};
use geo_traits::{GeometryTrait, GeometryType, MultiPointTrait};
use geo_types::{
    Coord, Geometry, LineString, MultiLineString, MultiPoint, MultiPolygon, Point, Polygon,
};

use crate::parquet_file::GeometryEncoding;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) enum Kind {
    Point,
    MultiPoint,
    LineString,
    MultiLineString,
    Polygon,
    MultiPolygon,
}

impl Kind {
    pub fn parse(encoding: &str) -> Option<Self> {
        Some(match encoding.to_ascii_lowercase().as_str() {
            "point" => Self::Point,
            "multipoint" => Self::MultiPoint,
            "linestring" => Self::LineString,
            "multilinestring" => Self::MultiLineString,
            "polygon" => Self::Polygon,
            "multipolygon" => Self::MultiPolygon,
            _ => return None,
        })
    }

    pub fn of(value: &Geometry) -> Result<Self> {
        Ok(match value {
            Geometry::Point(_) => Self::Point,
            Geometry::MultiPoint(_) => Self::MultiPoint,
            Geometry::LineString(_) => Self::LineString,
            Geometry::MultiLineString(_) => Self::MultiLineString,
            Geometry::Polygon(_) => Self::Polygon,
            Geometry::MultiPolygon(_) => Self::MultiPolygon,
            value => bail!(
                "unsupported geometry type: {:?}",
                std::mem::discriminant(value)
            ),
        })
    }

    pub fn name(self) -> &'static str {
        match self {
            Self::Point => "Point",
            Self::MultiPoint => "MultiPoint",
            Self::LineString => "LineString",
            Self::MultiLineString => "MultiLineString",
            Self::Polygon => "Polygon",
            Self::MultiPolygon => "MultiPolygon",
        }
    }

    pub fn merge(self, other: Self) -> Result<Self> {
        if self == other {
            return Ok(self);
        }
        for (single, multi) in [
            (Self::Point, Self::MultiPoint),
            (Self::LineString, Self::MultiLineString),
            (Self::Polygon, Self::MultiPolygon),
        ] {
            if (self, other) == (single, multi) || (self, other) == (multi, single) {
                // Points use a different LOD pipeline from multipoints.
                ensure!(
                    single != Self::Point,
                    "input mixes Point and MultiPoint geometries"
                );
                return Ok(multi);
            }
        }
        bail!(
            "input mixes {} and {} geometries",
            self.name(),
            other.name()
        )
    }

    fn depth(self) -> usize {
        match self {
            Self::Point => 0,
            Self::MultiPoint | Self::LineString => 1,
            Self::MultiLineString | Self::Polygon => 2,
            Self::MultiPolygon => 3,
        }
    }
}

pub(super) fn read(
    array: &dyn Array,
    index: usize,
    native: Option<Kind>,
) -> Result<Option<Geometry>> {
    if array.is_null(index) {
        return Ok(None);
    }
    let value = if let Some(kind) = native {
        read_native(array, index, kind)?
    } else {
        let bytes = if let Some(a) = array.as_any().downcast_ref::<BinaryArray>() {
            a.value(index)
        } else if let Some(a) = array.as_any().downcast_ref::<LargeBinaryArray>() {
            a.value(index)
        } else if let Some(a) = array.as_any().downcast_ref::<BinaryViewArray>() {
            a.value(index)
        } else {
            bail!("expected WKB binary geometry or a declared GeoArrow encoding");
        };
        let wkb = wkb::reader::read_wkb(bytes)?;
        match wkb.as_type() {
            // geo-types represents an empty point as a pair of NaNs.
            GeometryType::Point(point) => point
                .try_to_point()
                .map_or_else(empty_point, Geometry::Point),
            GeometryType::MultiPoint(points) => MultiPoint(
                points
                    .points()
                    .map(|point| {
                        point
                            .try_to_point()
                            .unwrap_or_else(|| Point::new(f64::NAN, f64::NAN))
                    })
                    .collect(),
            )
            .into(),
            GeometryType::GeometryCollection(_) => {
                bail!("geometry collections are not a supported GeoParquet output type")
            }
            _ => wkb
                .try_to_geometry()
                .ok_or_else(|| anyhow::anyhow!("unsupported WKB geometry"))?,
        }
    };
    Ok(Some(value))
}

fn empty_point() -> Geometry {
    Point::new(f64::NAN, f64::NAN).into()
}

fn read_native(array: &dyn Array, index: usize, kind: Kind) -> Result<Geometry> {
    Ok(match kind {
        Kind::Point => Point(coord(array, index)?).into(),
        Kind::LineString => line(array, index)?.into(),
        Kind::MultiPoint => {
            MultiPoint(line(array, index)?.0.into_iter().map(Point).collect()).into()
        }
        Kind::Polygon => polygon(array, index)?.into(),
        Kind::MultiLineString => {
            let parts = list(array, index)?;
            MultiLineString(
                (0..parts.len())
                    .map(|i| line(parts.as_ref(), i))
                    .collect::<Result<_>>()?,
            )
            .into()
        }
        Kind::MultiPolygon => {
            let parts = list(array, index)?;
            MultiPolygon(
                (0..parts.len())
                    .map(|i| polygon(parts.as_ref(), i))
                    .collect::<Result<_>>()?,
            )
            .into()
        }
    })
}

fn coord(array: &dyn Array, index: usize) -> Result<Coord> {
    let read_f64 = |a: &dyn Array, i: usize| -> Result<f64> {
        let a = a
            .as_any()
            .downcast_ref::<Float64Array>()
            .ok_or_else(|| anyhow::anyhow!("GeoArrow coordinate is not float64"))?;
        Ok(if a.is_null(i) { f64::NAN } else { a.value(i) })
    };
    if let Some(a) = array.as_any().downcast_ref::<StructArray>() {
        let x = a
            .column_by_name("x")
            .ok_or_else(|| anyhow::anyhow!("missing x coordinate"))?;
        let y = a
            .column_by_name("y")
            .ok_or_else(|| anyhow::anyhow!("missing y coordinate"))?;
        return Ok(Coord {
            x: read_f64(x.as_ref(), index)?,
            y: read_f64(y.as_ref(), index)?,
        });
    }
    if let Some(a) = array.as_any().downcast_ref::<FixedSizeListArray>() {
        let xy = a.value(index);
        ensure!(
            xy.len() >= 2,
            "GeoArrow coordinate needs at least two dimensions"
        );
        return Ok(Coord {
            x: read_f64(xy.as_ref(), 0)?,
            y: read_f64(xy.as_ref(), 1)?,
        });
    }
    bail!("invalid GeoArrow coordinate layout")
}

fn list(array: &dyn Array, index: usize) -> Result<ArrayRef> {
    if let Some(a) = array.as_any().downcast_ref::<ListArray>() {
        return Ok(a.value(index));
    }
    if let Some(a) = array.as_any().downcast_ref::<LargeListArray>() {
        return Ok(a.value(index));
    }
    bail!("invalid GeoArrow list layout")
}

fn line(array: &dyn Array, index: usize) -> Result<LineString> {
    let vertices = list(array, index)?;
    Ok(LineString(
        (0..vertices.len())
            .map(|i| coord(vertices.as_ref(), i))
            .collect::<Result<_>>()?,
    ))
}

fn polygon(array: &dyn Array, index: usize) -> Result<Polygon> {
    let rings = list(array, index)?;
    let mut rings = (0..rings.len()).map(|i| line(rings.as_ref(), i));
    let exterior = rings
        .next()
        .transpose()?
        .unwrap_or_else(|| LineString(vec![]));
    Ok(Polygon::new(exterior, rings.collect::<Result<_>>()?))
}

pub(super) fn paths(geometry: &Geometry) -> Vec<&[Coord]> {
    fn rings(polygon: &Polygon) -> impl Iterator<Item = &[Coord]> {
        std::iter::once(polygon.exterior().0.as_slice())
            .chain(polygon.interiors().iter().map(|ring| ring.0.as_slice()))
    }
    match geometry {
        Geometry::Point(p) => vec![std::slice::from_ref(&p.0)],
        Geometry::MultiPoint(p) => p.0.iter().map(|p| std::slice::from_ref(&p.0)).collect(),
        Geometry::LineString(s) => vec![&s.0],
        Geometry::MultiLineString(s) => s.0.iter().map(|p| p.0.as_slice()).collect(),
        Geometry::Polygon(p) => rings(p).collect(),
        Geometry::MultiPolygon(p) => p.0.iter().flat_map(rings).collect(),
        _ => Vec::new(),
    }
}

fn promote(geometry: Geometry, kind: Kind) -> Geometry {
    match (geometry, kind) {
        (Geometry::LineString(s), Kind::MultiLineString) => MultiLineString(vec![s]).into(),
        (Geometry::Polygon(p), Kind::MultiPolygon) => MultiPolygon(vec![p]).into(),
        (g, _) => g,
    }
}

pub(super) fn encode(
    geometries: Vec<Option<Geometry>>,
    kind: Kind,
    encoding: GeometryEncoding,
) -> Result<ArrayRef> {
    let values = geometries.into_iter().map(|g| {
        if kind == Kind::Point {
            Some(g.unwrap_or_else(empty_point))
        } else {
            g.map(|g| promote(g, kind))
        }
    });
    match encoding {
        GeometryEncoding::Wkb => {
            let mut writer = BinaryBuilder::new();
            let mut bytes = Vec::new();
            for value in values {
                if let Some(geometry) = value {
                    bytes.clear();
                    wkb::writer::write_geometry(&mut bytes, &geometry, &Default::default())?;
                    writer.append_value(&bytes);
                } else {
                    writer.append_null();
                }
            }
            Ok(Arc::new(writer.finish()))
        }
        GeometryEncoding::GeoArrow => {
            let values = values.collect::<Vec<_>>();
            let mut builder = NativeArray::new(kind.depth());
            for value in &values {
                builder.push(value.as_ref());
            }
            builder.finish()
        }
    }
}

/// Each list nesting level gets its own offsets. Coordinate leaves are shared
/// by all geometry families and stored separately so Parquet can split x and y.
struct NativeArray {
    offsets: Vec<Vec<i32>>,
    present: Vec<bool>,
    x: Vec<f64>,
    y: Vec<f64>,
}

impl NativeArray {
    fn new(depth: usize) -> Self {
        Self {
            offsets: vec![vec![0]; depth],
            present: Vec::new(),
            x: Vec::new(),
            y: Vec::new(),
        }
    }

    fn extend(&mut self, points: impl IntoIterator<Item = Coord>) {
        for Coord { x, y } in points {
            self.x.push(x);
            self.y.push(y);
        }
    }

    fn close(&mut self, level: usize) {
        let n = self
            .offsets
            .get(level + 1)
            .map_or(self.x.len(), |o| o.len() - 1);
        self.offsets[level].push(i32::try_from(n).unwrap_or(-1));
    }

    fn ring(&mut self, ring: &[Coord], level: usize) {
        self.extend(ring.iter().copied());
        if level > 0 {
            self.close(level);
        }
    }

    fn polygon(&mut self, polygon: &Polygon, level: usize) {
        for ring in std::iter::once(polygon.exterior()).chain(polygon.interiors()) {
            self.ring(&ring.0, level + 1);
        }
        if level > 0 {
            self.close(level);
        }
    }

    fn push(&mut self, geometry: Option<&Geometry>) {
        self.present.push(geometry.is_some());
        match geometry {
            Some(Geometry::Point(p)) => self.extend([p.0]),
            None if self.offsets.is_empty() => self.extend([Coord { x: 0.0, y: 0.0 }]),
            Some(Geometry::MultiPoint(p)) => self.extend(p.0.iter().map(|p| p.0)),
            Some(Geometry::LineString(s)) => self.ring(&s.0, 0),
            Some(Geometry::MultiLineString(lines)) => {
                for line in &lines.0 {
                    self.ring(&line.0, 1);
                }
            }
            Some(Geometry::Polygon(p)) => self.polygon(p, 0),
            Some(Geometry::MultiPolygon(parts)) => {
                for part in &parts.0 {
                    self.polygon(part, 1);
                }
            }
            _ => {}
        }
        if !self.offsets.is_empty() {
            self.close(0);
        }
    }

    fn finish(self) -> Result<ArrayRef> {
        let leaf_fields = vec![
            Field::new("x", DataType::Float64, self.offsets.is_empty()),
            Field::new("y", DataType::Float64, self.offsets.is_empty()),
        ];
        let leaves: Vec<ArrayRef> = vec![
            Arc::new(Float64Array::from(self.x)),
            Arc::new(Float64Array::from(self.y)),
        ];
        let mut array: ArrayRef = Arc::new(StructArray::try_new(leaf_fields.into(), leaves, None)?);
        let nulls = self
            .present
            .contains(&false)
            .then(|| NullBuffer::from(self.present));
        for (i, offsets) in self.offsets.into_iter().enumerate().rev() {
            ensure!(
                offsets.last().is_some_and(|n| *n >= 0),
                "GeoArrow row group exceeds 32-bit list offsets"
            );
            let field = Arc::new(Field::new("element", array.data_type().clone(), false));
            array = Arc::new(ListArray::try_new(
                field,
                OffsetBuffer::new(ScalarBuffer::from(offsets)),
                array,
                if i == 0 { nulls.clone() } else { None },
            )?);
        }
        Ok(array)
    }
}

pub(super) fn vertex_errors(rows: &[Option<Geometry>], caps: &[u8]) -> Result<ArrayRef> {
    let mut offsets = vec![0];
    let mut codes = Vec::new();
    for (geometry, cap) in rows.iter().zip(caps) {
        if let Some(geometry) = geometry {
            for path in paths(geometry) {
                super::spatial::append_vertex_errors(path, *cap, &mut codes);
            }
        }
        offsets.push(i32::try_from(codes.len())?);
    }
    let field = Arc::new(Field::new("element", DataType::UInt8, false));
    Ok(Arc::new(ListArray::try_new(
        field,
        OffsetBuffer::new(ScalarBuffer::from(offsets)),
        Arc::new(UInt8Array::from(codes)),
        None,
    )?))
}
