import {
  DirectoryAdapter,
  type DirectoryAdapterOptions,
  mergeThreeWay,
} from "./directory";

// The tags are shared with native/file/content.blood. Preserve BOMs, bytes
// and line endings across scans, crash recovery, snapshots and writes.
const codec = {
  encode(bytes: Buffer, key: string) {
    const binary = () => "b:" + bytes.toString("base64");
    const bom = bytes.length >= 2 ? bytes.readUInt16LE() : 0;
    const tag =
      bom === 0xfeff
        ? "l:"
        : bom === 0xfffe
          ? "r:"
          : /\.json$/i.test(key)
            ? "j:"
            : "t:";
    const encoding =
      tag === "l:" ? "utf-16le" : tag === "r:" ? "utf-16be" : "utf-8";
    try {
      const text = new TextDecoder(encoding, {
        fatal: true,
        ignoreBOM: true,
      }).decode(encoding === "utf-8" ? bytes : bytes.subarray(2));
      return /[\x00-\x08\x0b\x0e-\x1f]/.test(text) || text.startsWith("%PDF-")
        ? binary()
        : tag + text;
    } catch {
      return binary();
    }
  },
  decode(value: string): Buffer {
    const text = value.slice(2);
    switch (value.slice(0, 2)) {
      case "t:":
      case "j:":
        return Buffer.from(text);
      case "l:":
        return Buffer.from("\ufeff" + text, "utf16le");
      case "r:":
        return Buffer.from("\ufeff" + text, "utf16le").swap16();
      case "b:": {
        const bytes = Buffer.from(text, "base64");
        if (bytes.toString("base64") === text) return bytes;
      }
    }
    throw Error("invalid_file_encoding");
  },
};

export class FileAdapter extends DirectoryAdapter {
  constructor(
    directory: string,
    options?: Omit<DirectoryAdapterOptions, "extensions">,
  ) {
    super(directory, options, codec);
  }

  override merge(base: string, left: string, right: string): string | null {
    if (left === right || base === right) return left;
    if (left === base) return right;
    const tag = base.slice(0, 2);
    if (tag === "b:" || !left.startsWith(tag) || !right.startsWith(tag))
      return null;
    const result = mergeThreeWay(base.slice(2), left.slice(2), right.slice(2));
    if (result === null) return null;
    if (tag === "j:") {
      try {
        JSON.parse(result);
      } catch {
        return null;
      }
    }
    return tag + result;
  }
}
