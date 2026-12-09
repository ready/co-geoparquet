declare module 'zstd-codec' {
  interface ZstdSimple {
    compress(data: Uint8Array): Uint8Array
    decompress(data: Uint8Array): Uint8Array
  }
  interface ZstdStreaming {
    decompressChunks(chunks: Uint8Array[]): Promise<Uint8Array>
  }
  interface Zstd {
    Simple: new () => ZstdSimple
    Streaming: new () => ZstdStreaming
  }
  export const ZstdCodec: {
    run(callback: (zstd: Zstd) => void): void
  }
}
