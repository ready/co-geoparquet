use std::path::PathBuf;

use _writer::native::{BuildOptions, build};
use anyhow::Result;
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
        options: BuildOptions,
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
    }
    Ok(())
}
