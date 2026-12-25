//! Private DSH runtime & joint upgrade engine (P0–P5).
//!
//! Manages isolated `@deepseek-ai/dsh` runtimes under `<home>/runtimes/<runtimeId>/`,
//! immutable assistant artifacts under `<home>/releases/<artifactId>/`,
//! generation manifests under `<home>/deployments/<generationId>/manifest.json`,
//! bound staging plans under `<home>/staging/<planId>/`,
//! atomic commits via `<home>/run/active.json`,
//! directional data compatibility, idempotent crash recovery, and reference-counted quarantine GC.

pub mod adopt;
pub mod bootstrap;
pub mod gc;
pub mod hash;
pub mod model;
pub mod prepare;
pub mod repo;
pub mod service;
pub mod resolver;
pub mod runtime_store;
pub mod source;
pub mod switch;

#[cfg(test)]
mod tests;
