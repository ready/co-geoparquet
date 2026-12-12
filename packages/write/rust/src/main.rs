use std::path::PathBuf;

use _writer::inspect::{inspect, thousands};
use _writer::native::{BuildOptions, build, embed_footer};
use anyhow::Result;
use base64::Engine;
use clap::{Parser, Subcommand};

#[derive(Parser)]
#[command(about = "Build cloud-optimized GeoParquet with the native Rust writer")]
struct Cli {
    #[command(subcommand)]
    command: Command,
}

#[derive(Subcommand)]
enum Command {
    Build {
        input: PathBuf,
        output: PathBuf,
        #[arg(long)]
        manifest: Option<PathBuf>,
        #[command(flatten)]
        options: Box<BuildOptions>,
    },
    /// Print a readable summary of a .gpqm manifest.
    Inspect {
        /// Path to a .gpqm manifest file.
        manifest: PathBuf,
        /// Row groups to preview per layer.
        #[arg(long, default_value_t = 8, value_name = "N")]
        rows: usize,
    },
    /// Add a trimmed Parquet footer to an existing artifact's .gpqm manifest.
    EmbedFooter {
        /// Artifact .parquet file(s); each manifest is the .gpqm beside it.
        #[arg(required = true)]
        parquet: Vec<PathBuf>,
    },
}

fn main() -> Result<()> {
    match Cli::parse().command {
        Command::Build {
            input,
            output,
            manifest,
            options,
        } => {
            let manifest = manifest.unwrap_or_else(|| output.with_extension("gpqm"));
            let result = build(&input, &output, &manifest, &options)?;
            println!(
                "wrote {} rows in {} row groups across {} levels",
                result.rows, result.row_groups, result.levels
            );
            println!("{}\n{}", output.display(), manifest.display());
        }
        Command::Inspect { manifest, rows } => print!("{}", inspect(&manifest, rows)?),
        Command::EmbedFooter { parquet } => {
            for parquet in parquet {
                let manifest = parquet.with_extension("gpqm");
                let before = std::fs::metadata(&manifest).map(|m| m.len()).unwrap_or(0);
                let header = embed_footer(&parquet, &manifest)?;
                let footer = base64::engine::general_purpose::STANDARD
                    .decode(header["footer"].as_str().unwrap_or_default())?;
                println!(
                    "{}: {} -> {} B (footer {} B, parquet {} B)",
                    manifest.file_name().unwrap_or_default().display(),
                    thousands(before as i64),
                    thousands(std::fs::metadata(&manifest)?.len() as i64),
                    thousands(footer.len() as i64),
                    thousands(header["parquet_bytes"].as_i64().unwrap_or(0)),
                );
            }
        }
    }
    Ok(())
}
