import { closeSync, constants, fstatSync, lstatSync, mkdirSync, openSync, realpathSync } from 'node:fs'
import { basename, dirname, join, resolve, sep } from 'node:path'

const SYSTEM_SYMLINKS = new Set(['/tmp', '/var', '/etc', '/var/run'])

function currentUid() {
  if (typeof process.getuid !== 'function') throw Error('unsupported platform')
  return process.getuid()
}

function assertTrustedAncestors(dirPath, uid, allowSystemSymlinks = true) {
  const abs = resolve(dirPath)
  const root = lstatSync('/')
  if (!root.isDirectory() || root.uid !== 0 || (root.mode & 0o022) !== 0)
    throw Error('unsafe directory')
  const parts = abs.split(sep).filter(Boolean)
  let cur = '/'
  let parent = root
  for (const part of parts) {
    const next = cur === '/' ? '/' + part : cur + '/' + part
    const st = lstatSync(next)
    if (st.isSymbolicLink()) {
      if (!allowSystemSymlinks || !SYSTEM_SYMLINKS.has(next) || st.uid !== 0 ||
          parent.uid !== 0 || (parent.mode & 0o022) !== 0)
        throw Error('unsafe directory')
      const real = realpathSync(next)
      cur = assertTrustedAncestors(real, uid, false)
      parent = lstatSync(cur)
      continue
    }
    if (!st.isDirectory()) throw Error('unsafe directory')
    if (st.uid !== 0 && st.uid !== uid) throw Error('unsafe directory')
    const stickyRoot = st.uid === 0 && (st.mode & 0o1000) !== 0
    if ((st.mode & 0o022) !== 0 && !stickyRoot) throw Error('unsafe directory')
    cur = next
    parent = st
  }
  return cur
}

function openLeafPrivateDir(canonicalDir, uid) {
  const fd = openSync(canonicalDir, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW)
  try {
    const stat = fstatSync(fd)
    if (!stat.isDirectory() || stat.uid !== uid || (stat.mode & 0o7777) !== 0o700)
      throw Error('unsafe directory')
    const ls = lstatSync(canonicalDir)
    if (ls.isSymbolicLink() || !ls.isDirectory() || ls.dev !== stat.dev || ls.ino !== stat.ino ||
        ls.uid !== uid || (ls.mode & 0o7777) !== 0o700)
      throw Error('unsafe directory')
    return { fd, stat, path: canonicalDir }
  } catch (error) {
    closeSync(fd)
    throw error
  }
}

function verifyLeafDir(handle, uid) {
  const stat = fstatSync(handle.fd)
  const ls = lstatSync(handle.path)
  if (!stat.isDirectory() || stat.uid !== uid || (stat.mode & 0o7777) !== 0o700 ||
      ls.isSymbolicLink() || !ls.isDirectory() || ls.dev !== handle.stat.dev ||
      ls.ino !== handle.stat.ino || ls.uid !== uid || (ls.mode & 0o7777) !== 0o700)
    throw Error('unsafe directory')
}

/**
 * Validate an existing storage directory and hold its descriptor open across fn.
 * @template T
 * @param {string} dirPath
 * @param {(canonicalDir: string, uid: number, verifyDir: () => void) => T} fn
 * @returns {T}
 */
export function withPrivateDirectory(dirPath, fn) {
  const uid = currentUid()
  const abs = resolve(dirPath)
  if (abs === '/') throw Error('unsafe directory')
  const parentCanonical = assertTrustedAncestors(dirname(abs), uid)
  const canonicalDir = join(parentCanonical, basename(abs))
  const handle = openLeafPrivateDir(canonicalDir, uid)
  const verifyDir = () => verifyLeafDir(handle, uid)
  try {
    const result = fn(handle.path, uid, verifyDir)
    verifyDir()
    return result
  } finally {
    closeSync(handle.fd)
  }
}

/**
 * Ensure a private 0700 storage directory exists. Never weakens or accepts an unsafe existing path.
 * @param {string} dirPath
 * @returns {string}
 */
export function ensurePrivateDirectory(dirPath) {
  const uid = currentUid()
  const abs = resolve(dirPath)
  if (abs === '/') throw Error('unsafe directory')
  let exists = true
  try {
    lstatSync(abs)
  } catch (error) {
    if (error?.code !== 'ENOENT') throw error
    exists = false
  }
  if (!exists) {
    const missing = []
    let probe = abs
    for (;;) {
      try {
        lstatSync(probe)
        break
      } catch (error) {
        if (error?.code !== 'ENOENT') throw error
        if (probe === '/') throw Error('unsafe directory')
        missing.unshift(basename(probe))
        probe = dirname(probe)
      }
    }
    let cur = assertTrustedAncestors(probe, uid)
    for (const part of missing) {
      cur = join(cur, part)
      mkdirSync(cur, { mode: 0o700 })
    }
  }
  return withPrivateDirectory(abs, dir => dir)
}

/**
 * Return targetPath plus any equivalent path formed by swapping a verified
 * root-owned system symlink prefix (such as /var <-> /private/var or
 * /tmp <-> /private/tmp). Never follows or accepts untrusted symlinks.
 * @param {string} targetPath
 * @returns {string[]}
 */
export function systemSymlinkPathVariants(targetPath) {
  const abs = resolve(targetPath)
  const variants = new Set([abs])
  if (typeof process.getuid !== 'function') return Array.from(variants)
  const uid = process.getuid()
  for (const link of SYSTEM_SYMLINKS) {
    let target
    try {
      const st = lstatSync(link)
      if (!st.isSymbolicLink() || st.uid !== 0) continue
      assertTrustedAncestors(dirname(link), uid, false)
      target = assertTrustedAncestors(realpathSync(link), uid, false)
    } catch {
      continue
    }
    if (target === link) continue
    if (abs.startsWith(target + '/')) {
      variants.add(link + abs.slice(target.length))
    } else if (abs.startsWith(link + '/')) {
      variants.add(target + abs.slice(link.length))
    }
  }
  return Array.from(variants)
}
