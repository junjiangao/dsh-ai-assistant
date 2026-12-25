//! Pure-Rust SHA-256 and deterministic identity computation for private DSH runtimes,
//! assistant artifacts, and deployment generations.

use std::fs::{self, File};
use std::io::Read;
use std::path::Path;

const K: [u32; 64] = [
    0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
    0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
    0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
    0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
    0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
    0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
    0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
    0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
];

struct Sha256 {
    state: [u32; 8],
    buf: [u8; 64],
    buf_len: usize,
    total_len: u64,
}

impl Sha256 {
    fn new() -> Self {
        Self {
            state: [
                0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab,
                0x5be0cd19,
            ],
            buf: [0u8; 64],
            buf_len: 0,
            total_len: 0,
        }
    }

    fn update(&mut self, mut data: &[u8]) {
        self.total_len = self.total_len.wrapping_add(data.len() as u64);
        if self.buf_len > 0 {
            let take = (64 - self.buf_len).min(data.len());
            self.buf[self.buf_len..self.buf_len + take].copy_from_slice(&data[..take]);
            self.buf_len += take;
            data = &data[take..];
            if self.buf_len == 64 {
                let block = self.buf;
                self.compress(&block);
                self.buf_len = 0;
            }
        }
        while data.len() >= 64 {
            let block: [u8; 64] = data[..64].try_into().unwrap();
            self.compress(&block);
            data = &data[64..];
        }
        if !data.is_empty() {
            self.buf[..data.len()].copy_from_slice(data);
            self.buf_len = data.len();
        }
    }

    fn finalize(mut self) -> [u8; 32] {
        let bit_len = self.total_len.wrapping_mul(8);
        self.buf[self.buf_len] = 0x80;
        self.buf_len += 1;
        if self.buf_len > 56 {
            self.buf[self.buf_len..64].fill(0);
            let block = self.buf;
            self.compress(&block);
            self.buf_len = 0;
        }
        self.buf[self.buf_len..56].fill(0);
        self.buf[56..64].copy_from_slice(&bit_len.to_be_bytes());
        let block = self.buf;
        self.compress(&block);

        let mut out = [0u8; 32];
        for (i, word) in self.state.iter().enumerate() {
            out[i * 4..(i + 1) * 4].copy_from_slice(&word.to_be_bytes());
        }
        out
    }

    fn compress(&mut self, block: &[u8; 64]) {
        let mut w = [0u32; 64];
        for i in 0..16 {
            w[i] = u32::from_be_bytes([
                block[i * 4],
                block[i * 4 + 1],
                block[i * 4 + 2],
                block[i * 4 + 3],
            ]);
        }
        for i in 16..64 {
            let s0 = w[i - 15].rotate_right(7) ^ w[i - 15].rotate_right(18) ^ (w[i - 15] >> 3);
            let s1 = w[i - 2].rotate_right(17) ^ w[i - 2].rotate_right(19) ^ (w[i - 2] >> 10);
            w[i] = w[i - 16]
                .wrapping_add(s0)
                .wrapping_add(w[i - 7])
                .wrapping_add(s1);
        }

        let [mut a, mut b, mut c, mut d, mut e, mut f, mut g, mut h] = self.state;
        for i in 0..64 {
            let s1 = e.rotate_right(6) ^ e.rotate_right(11) ^ e.rotate_right(25);
            let ch = (e & f) ^ ((!e) & g);
            let temp1 = h
                .wrapping_add(s1)
                .wrapping_add(ch)
                .wrapping_add(K[i])
                .wrapping_add(w[i]);
            let s0 = a.rotate_right(2) ^ a.rotate_right(13) ^ a.rotate_right(22);
            let maj = (a & b) ^ (a & c) ^ (b & c);
            let temp2 = s0.wrapping_add(maj);

            h = g;
            g = f;
            f = e;
            e = d.wrapping_add(temp1);
            d = c;
            c = b;
            b = a;
            a = temp1.wrapping_add(temp2);
        }

        let next = [a, b, c, d, e, f, g, h];
        for i in 0..8 {
            self.state[i] = self.state[i].wrapping_add(next[i]);
        }
    }
}

fn hex_lower(bytes: &[u8]) -> String {
    const HEX: &[u8; 16] = b"0123456789abcdef";
    let mut out = String::with_capacity(bytes.len() * 2);
    for &b in bytes {
        out.push(HEX[(b >> 4) as usize] as char);
        out.push(HEX[(b & 0x0f) as usize] as char);
    }
    out
}

pub fn sha256_bytes(data: &[u8]) -> String {
    let mut hasher = Sha256::new();
    hasher.update(data);
    hex_lower(&hasher.finalize())
}

pub fn sha256_str(text: &str) -> String {
    sha256_bytes(text.as_bytes())
}

pub fn sha256_parts(parts: &[&str]) -> String {
    let mut hasher = Sha256::new();
    for (idx, part) in parts.iter().enumerate() {
        if idx > 0 {
            hasher.update(&[0u8]);
        }
        hasher.update(part.as_bytes());
    }
    hex_lower(&hasher.finalize())
}

pub fn sha256_file(path: &Path) -> Result<String, String> {
    let mut file = File::open(path)
        .map_err(|error| format!("无法读取文件 {} 计算摘要：{error}", path.display()))?;
    let mut hasher = Sha256::new();
    let mut buf = [0u8; 16384];
    loop {
        let n = file
            .read(&mut buf)
            .map_err(|error| format!("读取文件 {} 失败：{error}", path.display()))?;
        if n == 0 {
            break;
        }
        hasher.update(&buf[..n]);
    }
    Ok(hex_lower(&hasher.finalize()))
}

/// Computes a deterministic SHA-256 over regular files and symlink targets in a directory tree,
/// ignoring `.git` and `node_modules` when `skip_heavy` is true.
pub fn sha256_dir(root: &Path, skip_heavy: bool) -> Result<String, String> {
    directory_digest(root, skip_heavy, false)
}

// 旧清单可能先于 DSH 首次生成 cordis.yml。仅在该文件与当前配置完全一致时调用。
pub(super) fn directory_digest(
    root: &Path,
    skip_heavy: bool,
    omit_cordis: bool,
) -> Result<String, String> {
    digest_tree(root, skip_heavy, omit_cordis, false)
}

// 与制品复制规则一致，重新编译 CLI 不改变本地源码版本。
pub(super) fn source_digest(root: &Path) -> Result<String, String> {
    digest_tree(root, true, false, true)
}

fn digest_tree(
    root: &Path,
    skip_heavy: bool,
    omit_cordis: bool,
    source: bool,
) -> Result<String, String> {
    let mut entries: Vec<(String, String)> = Vec::new();
    collect_dir_hashes(root, root, skip_heavy, source, &mut entries)?;
    if omit_cordis {
        entries.retain(|(name, _)| name != "cordis.yml");
    }
    entries.sort_by(|a, b| a.0.cmp(&b.0));
    let mut hasher = Sha256::new();
    for (rel, digest) in entries {
        hasher.update(rel.as_bytes());
        hasher.update(b"\0");
        hasher.update(digest.as_bytes());
        hasher.update(b"\n");
    }
    Ok(hex_lower(&hasher.finalize()))
}

fn collect_dir_hashes(
    base: &Path,
    dir: &Path,
    skip_heavy: bool,
    source: bool,
    out: &mut Vec<(String, String)>,
) -> Result<(), String> {
    let read_dir =
        fs::read_dir(dir).map_err(|error| format!("无法遍历目录 {}：{error}", dir.display()))?;
    for entry in read_dir {
        let entry = entry.map_err(|error| format!("遍历目录项失败：{error}"))?;
        let name = entry.file_name();
        let name_str = name.to_string_lossy();
        if (source && name_str == "target")
            || skip_heavy && (name_str == ".git" || name_str == "node_modules")
        {
            continue;
        }
        let path = entry.path();
        let meta = fs::symlink_metadata(&path)
            .map_err(|error| format!("读取元数据 {} 失败：{error}", path.display()))?;
        let rel = path
            .strip_prefix(base)
            .map_err(|error| error.to_string())?
            .to_string_lossy()
            .into_owned();
        if meta.file_type().is_symlink() {
            let target = fs::read_link(&path)
                .map_err(|error| format!("读取符号链接 {} 失败：{error}", path.display()))?;
            out.push((rel, format!("symlink:{}", target.to_string_lossy())));
        } else if meta.is_dir() {
            collect_dir_hashes(base, &path, skip_heavy, source, out)?;
        } else if meta.is_file() {
            let digest = sha256_file(&path)?;
            out.push((rel, format!("file:{digest}")));
        }
    }
    Ok(())
}

fn sanitize_segment(input: &str) -> String {
    let sanitized: String = input
        .chars()
        .map(|c| {
            if c.is_ascii_alphanumeric() || c == '.' || c == '-' || c == '_' {
                c
            } else {
                '_'
            }
        })
        .collect();
    if sanitized.is_empty() {
        "unknown".into()
    } else {
        sanitized
    }
}

pub fn compute_release_artifact_id(
    tag: &str,
    tarball_sha256: &str,
    profile_inputs_digest: &str,
) -> String {
    let hash = sha256_parts(&["release", tag, tarball_sha256, profile_inputs_digest]);
    format!("rel-{}-{}", sanitize_segment(tag), &hash[..16])
}

pub fn compute_git_artifact_id(
    repo_url: &str,
    commit: &str,
    content_digest: &str,
    profile_inputs_digest: &str,
) -> String {
    let hash = sha256_parts(&[
        "git",
        repo_url,
        commit,
        content_digest,
        profile_inputs_digest,
    ]);
    let short = &commit[..commit.len().min(12)];
    format!("git-{}-{}", sanitize_segment(short), &hash[..16])
}

pub fn compute_local_artifact_id(
    commit: Option<&str>,
    dirty: bool,
    content_digest: &str,
    profile_inputs_digest: &str,
) -> String {
    let commit_label = match (commit, dirty) {
        (Some(c), false) => &c[..c.len().min(12)],
        (Some(c), true) => &c[..c.len().min(8)],
        (None, _) => "local",
    };
    let dirty_tag = if dirty { "dirty" } else { "clean" };
    let hash = sha256_parts(&[
        "local",
        commit.unwrap_or(""),
        dirty_tag,
        content_digest,
        profile_inputs_digest,
    ]);
    let prefix = if dirty {
        format!("{commit_label}-dirty")
    } else {
        commit_label.to_owned()
    };
    format!("local-{}-{}", sanitize_segment(&prefix), &hash[..16])
}

pub fn compute_runtime_id(
    package: &str,
    version: &str,
    integrity: &str,
    lock_digest: &str,
    os: &str,
    arch: &str,
    node_abi: &str,
    build_options: &str,
) -> String {
    let hash = sha256_parts(&[
        "runtime",
        package,
        version,
        integrity,
        lock_digest,
        os,
        arch,
        node_abi,
        build_options,
    ]);
    format!(
        "dsh-{}-{}-{}-abi{}-{}",
        sanitize_segment(version),
        sanitize_segment(os),
        sanitize_segment(arch),
        sanitize_segment(node_abi),
        &hash[..16]
    )
}

pub fn compute_generation_id(
    artifact_id: &str,
    runtime_id: &str,
    bundle: &str,
    im_bundle: &str,
    profile_lock_digest: &str,
    profile_managed_digest: &str,
    extra_plugins_digest: &str,
) -> String {
    let hash = sha256_parts(&[
        "gen",
        artifact_id,
        runtime_id,
        bundle,
        im_bundle,
        profile_lock_digest,
        profile_managed_digest,
        extra_plugins_digest,
    ]);
    format!("gen-{}", &hash[..16])
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn sha256_matches_standard_vectors() {
        assert_eq!(
            sha256_str(""),
            "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855"
        );
        assert_eq!(
            sha256_str("abc"),
            "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad"
        );
    }

    #[test]
    fn runtime_and_generation_ids_are_deterministic_and_sensitive() {
        let r1 = compute_runtime_id(
            "@deepseek-ai/dsh",
            "0.3.0-rc.4",
            "sha512-aaa",
            "lock1",
            "linux",
            "x86_64",
            "127",
            "{}",
        );
        let r2 = compute_runtime_id(
            "@deepseek-ai/dsh",
            "0.3.0-rc.4",
            "sha512-bbb",
            "lock1",
            "linux",
            "x86_64",
            "127",
            "{}",
        );
        assert_ne!(
            r1, r2,
            "same version with different integrity must produce distinct runtimeId"
        );
        assert!(r1.starts_with("dsh-0.3.0-rc.4-linux-x86_64-abi127-"));

        let g1 = compute_generation_id("rel-v1-a", &r1, "full", "0.3.0-rc.4", "pl1", "pm1", "ep1");
        let g2 = compute_generation_id("rel-v1-a", &r1, "core", "0.3.0-rc.4", "pl1", "pm1", "ep1");
        assert_ne!(
            g1, g2,
            "different bundle flavor must produce distinct generationId"
        );
    }
}
