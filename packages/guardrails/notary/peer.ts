// Who is on the other end of an accepted unix socket, as the kernel reports it (macOS only, bun only).
//
// The notary daemon must not believe what a caller says about itself, so it asks the kernel: getsockopt at level 0
// (SOL_LOCAL) with option 0x2 LOCAL_PEERPID (4 bytes) and option 0x5 LOCAL_PEERUUID (16 bytes) on the accepted
// descriptor. Option 0x2 is the pid, not the uuid. bun:ffi reaches libSystem with no native addon; Node 24 has no ffi
// (measured 2026-11-30, Cor-Incorporated/opencode#407), which is why the daemon runs under bun. The executable path of
// the peer pid comes from proc_pidpath.
import { dlopen, FFIType, ptr } from "bun:ffi"
import type { Socket } from "node:net"

const SOL_LOCAL = 0
const LOCAL_PEERPID = 0x2
const LOCAL_PEERUUID = 0x5
const PROC_PIDPATHINFO_MAXSIZE = 4 * 1024
const UUID_LENGTH = 36

export type Peer = { pid: number; uuid: string }

function open() {
  return dlopen("/usr/lib/libSystem.B.dylib", {
    getsockopt: { args: [FFIType.i32, FFIType.i32, FFIType.i32, FFIType.ptr, FFIType.ptr], returns: FFIType.i32 },
    proc_pidpath: { args: [FFIType.i32, FFIType.ptr, FFIType.u32], returns: FFIType.i32 },
    uuid_unparse: { args: [FFIType.ptr, FFIType.ptr], returns: FFIType.void },
  }).symbols
}

// Opened on first use, so that importing this file costs nothing where the daemon does not run.
let symbols: ReturnType<typeof open> | undefined

function system() {
  return (symbols ??= open())
}

function option(fd: number, name: "PEERPID" | "PEERUUID", bytes: number) {
  const value = Buffer.alloc(bytes)
  const length = Buffer.alloc(4)
  length.writeUInt32LE(bytes)
  const result = system().getsockopt(
    fd,
    SOL_LOCAL,
    name === "PEERPID" ? LOCAL_PEERPID : LOCAL_PEERUUID,
    ptr(value),
    ptr(length),
  )
  if (result !== 0 || length.readUInt32LE(0) !== bytes) throw new Error(`getsockopt(LOCAL_${name}) failed on fd ${fd}`)
  return value
}

/**
 * The kernel's view of the socket's peer. Bun's net handle exposes the descriptor of the accepted socket (measured on
 * 1.4.4; the public API has none), and two connections accepted in the same turn carry two descriptors. The uuid is
 * upper-cased, as the config keeps it (notary.ts `readConfig`): Apple's `uuid_unparse` prints upper case (measured
 * 2026-11-30) while the RFC spelling is lower, and the comparison with the enrolled one must not depend on the case
 * a library prints.
 */
export function peerOf(socket: Socket): Peer {
  const fd = (socket as unknown as { _handle: { fd: number } })._handle.fd
  const text = Buffer.alloc(UUID_LENGTH + 1)
  system().uuid_unparse(ptr(option(fd, "PEERUUID", 16)), ptr(text))
  return { pid: option(fd, "PEERPID", 4).readUInt32LE(0), uuid: text.toString("utf8", 0, UUID_LENGTH).toUpperCase() }
}

/** Absolute path of the executable of a live process, or undefined when there is no such process. */
export function executableOf(pid: number): string | undefined {
  if (pid <= 0) return undefined
  const buffer = Buffer.alloc(PROC_PIDPATHINFO_MAXSIZE)
  const length = system().proc_pidpath(pid, ptr(buffer), PROC_PIDPATHINFO_MAXSIZE)
  return length > 0 ? buffer.toString("utf8", 0, length) : undefined
}
