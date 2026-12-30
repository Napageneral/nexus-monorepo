import { __test__ } from "../src/adapter.ts";

const io = vi.hoisted(() => ({
  lstatSync: vi.fn(),
  openSync: vi.fn(),
  fstatSync: vi.fn(),
  readSync: vi.fn(),
  closeSync: vi.fn(),
  existsSync: vi.fn(),
  realpathSync: vi.fn(),
}));

vi.mock("node:fs", async (original) => ({ ...await original(), ...io }));

const fd = 42;
const file = {
  isFile: () => true,
  isSymbolicLink: () => false,
  dev: 1n,
  ino: 2n,
  nlink: 1n,
  size: 4n,
  mtimeNs: 1000000n,
  ctimeNs: 2000000n,
  mode: 0o400n,
  uid: BigInt(process.geteuid?.() ?? 0),
  gid: BigInt(process.getegid?.() ?? 0),
};

function supply(data: Buffer, maxRead = data.length) {
  io.readSync.mockImplementation((
    descriptor: number, buffer: Buffer, offset: number, length: number, position: number,
  ) => {
    expect(descriptor).toBe(fd);
    return data.copy(buffer, offset, position, position + Math.min(length, maxRead));
  });
}

function read(cap = 4) {
  return __test__.readBoundFile("evidence", cap);
}

beforeEach(() => {
  vi.resetAllMocks();
  io.lstatSync.mockReturnValue(file);
  io.openSync.mockReturnValue(fd);
  io.fstatSync.mockReturnValue(file);
  supply(Buffer.from("abcd"));
});

afterEach(() => {
  expect(io.closeSync.mock.calls).toEqual(io.openSync.mock.results
    .filter(({ type }) => type === "return")
    .map(({ value }) => [value]));
  for (const [, options] of [...io.lstatSync.mock.calls, ...io.fstatSync.mock.calls]) {
    expect(options).toEqual({ bigint: true });
  }
});

test("refuses an oversized path before opening", () => {
  expect(() => read(3)).toThrow(/metadata is unsafe/);
  expect(io.openSync).not.toHaveBeenCalled();
});

test.each([
  ["growth past the cap", { size: 9n }],
  ["growth within the cap", { size: 5n }],
  ["shrinkage", { size: 3n }],
  ["a hard link", { nlink: 2n }],
  ["a non-file", { isFile: () => false }],
  ["another device", { dev: 2n }],
  ["another inode", { ino: 3n }],
])("rejects %s on the opened descriptor before reading", (_, change) => {
  io.fstatSync.mockReturnValueOnce({ ...file, ...change });
  expect(() => read(8)).toThrow(/changed before read/);
  expect(io.readSync).not.toHaveBeenCalled();
});

test("detects growth with only a one-byte probe even if metadata looks unchanged", () => {
  supply(Buffer.from("abcdef"));
  expect(() => read()).toThrow(/grew during read/);
  expect(io.readSync.mock.calls.map((args) => args.slice(3))).toEqual([[4, 0], [1, 4]]);
});

test("rejects early EOF after a short read", () => {
  supply(Buffer.from("ab"));
  expect(() => read()).toThrow(/ended early/);
  expect(io.readSync).toHaveBeenCalledTimes(2);
});

for (const [source, stat] of [["descriptor", io.fstatSync], ["path", io.lstatSync]] as const) {
  test.each([
    ["mtime", { mtimeNs: file.mtimeNs + 1n }],
    ["ctime", { ctimeNs: file.ctimeNs + 1n }],
    ["link count", { nlink: 2n }],
    ["size", { size: 5n }],
    ["device", { dev: 2n }],
    ["inode", { ino: 3n }],
    ["file type", { isFile: () => false }],
  ])(`rejects a post-read ${source} change in %s`, (_, change) => {
    stat.mockReturnValueOnce(file).mockReturnValueOnce({ ...file, ...change });
    expect(() => read()).toThrow(/changed during read/);
  });
}

test("assembles exact-cap bytes from bounded short reads", () => {
  const data = Buffer.alloc(65539, 0x61);
  data.write("xyz", 65536);
  const metadata = { ...file, size: BigInt(data.length) };
  io.lstatSync.mockReturnValue(metadata);
  io.fstatSync.mockReturnValue(metadata);
  supply(data, 32768);
  expect(read(data.length).equals(data)).toBe(true);
  expect(io.readSync.mock.calls.map((args) => args.slice(3))).toEqual([
    [65536, 0], [32771, 32768], [3, 65536], [1, 65539],
  ]);
});

test("probes an empty file and returns zero bytes", () => {
  const empty = { ...file, size: 0n };
  io.lstatSync.mockReturnValue(empty);
  io.fstatSync.mockReturnValue(empty);
  supply(Buffer.alloc(0));
  expect(read(0)).toEqual(Buffer.alloc(0));
  expect(io.readSync.mock.calls.map((args) => args.slice(3))).toEqual([[1, 0]]);
});

test.each([
  ["first fstat", io.fstatSync, false],
  ["body read", io.readSync, false],
  ["probe", io.readSync, true],
  ["final fstat", io.fstatSync, true],
  ["final lstat", io.lstatSync, true],
])("closes on a thrown %s error", (_, operation, skipFirst) => {
  if (skipFirst) operation.mockReturnValueOnce(operation === io.readSync ? 4 : file);
  operation.mockImplementationOnce(() => { throw new Error("I/O failed"); });
  expect(() => read()).toThrow("I/O failed");
});

function select() {
  io.existsSync.mockReturnValue(true);
  io.realpathSync.mockReturnValue("/state");
  const snapshot = {} as Parameters<typeof __test__.selectedBackfillRows>[1];
  return __test__.selectedBackfillRows([], snapshot, "test", "/state");
}

test.each([
  ["mode", { mode: 0o600n }],
  ["owner", { uid: file.uid + 1n }],
  ["group", { gid: file.gid + 1n }],
  ["link count", { nlink: 2n }],
  ["symlink", { isSymbolicLink: () => true }],
])("selection custody rejects unsafe %s before opening", (_, change) => {
  io.lstatSync.mockReturnValue({ ...file, ...change });
  expect(select).toThrow(/selection custody is unsafe/);
  expect(io.openSync).not.toHaveBeenCalled();
});

test("selection custody rechecks permissions before parsing", () => {
  io.lstatSync.mockReturnValueOnce(file).mockReturnValueOnce(file)
    .mockReturnValue({ ...file, mode: 0o600n });
  expect(select).toThrow(/selection changed during read/);
});
