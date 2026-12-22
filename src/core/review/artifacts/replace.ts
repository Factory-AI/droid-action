import { randomUUID } from "crypto";
import * as fs from "fs/promises";
import * as path from "path";

export async function replaceReviewFile(filePath: string, serialized: string) {
  const partial = path.join(path.dirname(filePath), `${randomUUID()}.partial`);
  try {
    await fs.writeFile(partial, serialized);
    await fs.rename(partial, filePath);
  } catch (error) {
    await fs.rm(partial, { force: true }).catch(() => {});
    throw error;
  }
}
