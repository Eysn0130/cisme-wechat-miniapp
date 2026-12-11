import sharp from "sharp";
import { DomainError } from "@cisme/domain";

export async function encodeCommunityShareImage(bytes: Uint8Array, square = false): Promise<Buffer> {
  try {
    const image = await sharp(bytes, { limitInputPixels: 36_000_000 })
      .rotate()
      .resize({ width: 900, height: 900, fit: "inside", withoutEnlargement: true })
      .flatten({ background: "#ffffff" })
      .jpeg({ quality: 80 })
      .toBuffer();
    if (!square) return image;
    return await sharp(image)
      .resize({ width: 384, height: 384, fit: "contain", background: "#f7f2f8" })
      .jpeg({ quality: 76 })
      .toBuffer();
  } catch {
    throw new DomainError("COMMUNITY_SHARE_IMAGE_UNAVAILABLE", "分享封面暂时无法读取", 503);
  }
}
