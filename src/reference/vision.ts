import { promises as fs } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { ensureDir, exists, run, sha256 } from '../util.js';

const VISION_SWIFT = String.raw`
import Foundation
import Vision
import ImageIO
import CoreGraphics

struct Box: Codable {
  let x: Double
  let y: Double
  let w: Double
  let h: Double
}

struct TextRegion: Codable {
  let text: String
  let confidence: Double
  let box: Box
}

struct FaceRegion: Codable {
  let confidence: Double
  let box: Box
}

struct PaletteColor: Codable {
  let hex: String
  let ratio: Double
}

struct ImageResult: Codable {
  let path: String
  let width: Int
  let height: Int
  let textRegions: [TextRegion]
  let faces: [FaceRegion]
  let palette: [PaletteColor]
  let meanLuma: Double
  let contrast: Double
}

struct VisionFailure: Error, CustomStringConvertible {
  let description: String
}

func clamp(_ value: Double, _ low: Double = 0, _ high: Double = 1) -> Double {
  return min(high, max(low, value))
}

func normalizedBox(_ box: CGRect) -> Box {
  let x = clamp(Double(box.minX))
  let y = clamp(1 - Double(box.maxY))
  let w = clamp(Double(box.width), 0, 1 - x)
  let h = clamp(Double(box.height), 0, 1 - y)
  return Box(x: x, y: y, w: w, h: h)
}

func palette(_ image: CGImage) throws -> (colors: [PaletteColor], meanLuma: Double, contrast: Double) {
  let width = 64
  let height = 64
  var pixels = [UInt8](repeating: 0, count: width * height * 4)
  let colorSpace = CGColorSpaceCreateDeviceRGB()
  let info = CGBitmapInfo(rawValue: CGImageAlphaInfo.premultipliedLast.rawValue)
  let drawn = pixels.withUnsafeMutableBytes { raw -> Bool in
    guard let context = CGContext(
      data: raw.baseAddress,
      width: width,
      height: height,
      bitsPerComponent: 8,
      bytesPerRow: width * 4,
      space: colorSpace,
      bitmapInfo: info.rawValue
    ) else { return false }
    context.interpolationQuality = .low
    context.draw(image, in: CGRect(x: 0, y: 0, width: width, height: height))
    return true
  }
  if !drawn { throw VisionFailure(description: "Could not draw image for palette analysis") }

  struct Bin {
    var count = 0
    var r = 0
    var g = 0
    var b = 0
  }
  var bins: [Int: Bin] = [:]
  var lumaSum = 0.0
  var lumaSquared = 0.0
  var samples = 0
  for at in stride(from: 0, to: pixels.count, by: 4) {
    let alpha = Int(pixels[at + 3])
    if alpha < 16 { continue }
    let r = Int(pixels[at])
    let g = Int(pixels[at + 1])
    let b = Int(pixels[at + 2])
    let key = (r >> 4) << 8 | (g >> 4) << 4 | (b >> 4)
    var bin = bins[key] ?? Bin()
    bin.count += 1
    bin.r += r
    bin.g += g
    bin.b += b
    bins[key] = bin
    let luma = (0.2126 * Double(r) + 0.7152 * Double(g) + 0.0722 * Double(b)) / 255.0
    lumaSum += luma
    lumaSquared += luma * luma
    samples += 1
  }
  if samples == 0 { throw VisionFailure(description: "Image has no visible pixels") }
  let mean = lumaSum / Double(samples)
  let variance = max(0, lumaSquared / Double(samples) - mean * mean)
  let total = Double(samples)
  let top = bins.values.sorted { $0.count > $1.count }.prefix(6)
  let colors = top.map { bin -> PaletteColor in
    let count = max(1, bin.count)
    let r = bin.r / count
    let g = bin.g / count
    let b = bin.b / count
    let hex = String(format: "#%02x%02x%02x", r, g, b)
    return PaletteColor(hex: hex, ratio: clamp(Double(bin.count) / total))
  }
  return (colors, clamp(mean), clamp(sqrt(variance)))
}

func inspect(_ path: String) throws -> ImageResult {
  let url = URL(fileURLWithPath: path)
  guard let source = CGImageSourceCreateWithURL(url as CFURL, nil),
        let image = CGImageSourceCreateImageAtIndex(source, 0, nil) else {
    throw VisionFailure(description: "Could not read image: \(path)")
  }
  let width = image.width
  let height = image.height
  let handler = VNImageRequestHandler(cgImage: image, options: [:])

  let textRequest = VNRecognizeTextRequest()
  textRequest.recognitionLevel = .accurate
  textRequest.usesLanguageCorrection = true
  textRequest.recognitionLanguages = ["zh-Hans", "en-US"]
  try handler.perform([textRequest])
  let observations = (textRequest.results ?? []).sorted {
    let a = $0.boundingBox
    let b = $1.boundingBox
    if abs(a.minY - b.minY) > 0.01 { return a.minY > b.minY }
    return a.minX < b.minX
  }
  var textRegions: [TextRegion] = []
  for observation in observations {
    guard let candidate = observation.topCandidates(1).first else { continue }
    let text = candidate.string.trimmingCharacters(in: .whitespacesAndNewlines)
    if text.isEmpty { continue }
    textRegions.append(TextRegion(
      text: text,
      confidence: clamp(Double(candidate.confidence)),
      box: normalizedBox(observation.boundingBox)
    ))
  }

  let faceRequest = VNDetectFaceRectanglesRequest()
  try? handler.perform([faceRequest])
  let faces = (faceRequest.results ?? []).map {
    FaceRegion(confidence: clamp(Double($0.confidence)), box: normalizedBox($0.boundingBox))
  }

  let colors = try palette(image)
  return ImageResult(
    path: path,
    width: width,
    height: height,
    textRegions: textRegions,
    faces: faces,
    palette: colors.colors,
    meanLuma: colors.meanLuma,
    contrast: colors.contrast
  )
}

do {
  var results: [ImageResult] = []
  for path in CommandLine.arguments.dropFirst() {
    results.append(try inspect(path))
  }
  let data = try JSONEncoder().encode(results)
  if let text = String(data: data, encoding: .utf8) {
    print(text)
  } else {
    throw VisionFailure(description: "Could not encode OCR result")
  }
} catch {
  FileHandle.standardError.write(Data("reference-vision: \(error)\n".utf8))
  exit(1)
}
`;

type RawBox = { x: number; y: number; w: number; h: number };
type RawTextRegion = { text: string; confidence: number; box: RawBox };
type RawFace = { confidence: number; box: RawBox };
type RawPalette = { hex: string; ratio: number };

export type VisionFrame = {
  path: string;
  width: number;
  height: number;
  textRegions: RawTextRegion[];
  faces: RawFace[];
  palette: RawPalette[];
  meanLuma: number;
  contrast: number;
};

async function visionBinary() {
  const cache = process.env.OPENSTUDIO_VISION_CACHE ?? join(homedir(), '.openstudio', 'cache', 'reference-vision');
  await ensureDir(cache);
  const digest = sha256(VISION_SWIFT).slice(0, 12);
  const source = join(cache, `vision-${digest}.swift`);
  const binary = join(cache, `vision-${digest}`);
  if (await exists(binary)) return binary;
  try {
    await run('/usr/bin/xcrun', ['--find', 'swiftc'], { timeout: 20_000 });
  } catch (error) {
    throw Object.assign(
      new Error(`macOS Vision OCR is unavailable: ${error instanceof Error ? error.message : String(error)}`),
      { statusCode: 503 },
    );
  }
  await fs.writeFile(source, VISION_SWIFT, { mode: 0o600 });
  try {
    await run('/usr/bin/xcrun', ['swiftc', '-O', '-o', binary, source], { timeout: 180_000 });
  } catch (error) {
    throw Object.assign(
      new Error(`Could not compile the macOS Vision helper: ${error instanceof Error ? error.message : String(error)}`),
      { statusCode: 503 },
    );
  }
  await fs.chmod(binary, 0o700).catch(() => undefined);
  return binary;
}

export async function inspectFrames(files: string[]): Promise<Map<string, VisionFrame>> {
  const binary = await visionBinary();
  const result = new Map<string, VisionFrame>();
  for (let start = 0; start < files.length; start += 6) {
    const chunk = files.slice(start, start + 6);
    let stdout: string;
    try {
      ({ stdout } = await run(binary, chunk, { timeout: 180_000 }));
    } catch (error) {
      throw Object.assign(
        new Error(`macOS Vision OCR failed: ${error instanceof Error ? error.message : String(error)}`),
        { statusCode: 503 },
      );
    }
    let parsed: VisionFrame[];
    try {
      parsed = JSON.parse(stdout) as VisionFrame[];
    } catch (error) {
      throw Object.assign(
        new Error(`macOS Vision returned invalid JSON: ${error instanceof Error ? error.message : String(error)}`),
        { statusCode: 502 },
      );
    }
    for (const frame of parsed) result.set(frame.path, frame);
  }
  for (const file of files) {
    if (!result.has(file)) {
      throw Object.assign(new Error(`macOS Vision returned no result for ${file}`), { statusCode: 502 });
    }
  }
  return result;
}
