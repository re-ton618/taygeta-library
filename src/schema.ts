import { z } from "zod";
import { AppError } from "./errors";
import { WIDGET_TYPES, type ShareDocumentV2 } from "./types";

function codePointLength(value: string): number {
  return [...value].length;
}

export function normalizeName(value: string): string {
  return value.trim().replace(/\s+/gu, " ");
}

const boundedText = (maximum: number, normalize: (value: string) => string) => z.string().transform(normalize).superRefine((value, context) => {
  const length = codePointLength(value);
  if (length < 1 || length > maximum) context.addIssue({ code: "custom", message: `must contain 1 to ${maximum} Unicode code points` });
});

const coordinate = (minimum: number, maximum: number) => z.number().finite().safe().int().min(minimum).max(maximum);

const widgetSchema = z.object({
  id: z.string().min(1).max(128).regex(/^[A-Za-z0-9_-]+$/),
  type: z.enum(WIDGET_TYPES),
  x: coordinate(0, 10000),
  y: coordinate(0, 10000),
  w: coordinate(1, 12),
  h: coordinate(1, 1000),
}).strict();

const pageSchema = z.object({
  title: boundedText(40, (value) => value.trim()),
  widgets: z.array(widgetSchema).max(64).superRefine((widgets, context) => {
    const seen = new Set<string>();
    widgets.forEach((widget, index) => {
      if (seen.has(widget.id)) context.addIssue({ code: "custom", path: [index, "id"], message: "Widget IDs must be unique within each page" });
      seen.add(widget.id);
    });
  }),
}).strict();

export const shareDocumentSchema = z.object({
  name: boundedText(80, normalizeName),
  profile: z.object({
    version: z.literal(2),
    pages: z.array(pageSchema).min(1).max(64),
  }).strict(),
}).strict();

export function validateShareDocument(input: unknown): ShareDocumentV2 {
  const result = shareDocumentSchema.safeParse(input);
  if (!result.success) {
    throw new AppError(400, "INVALID_REQUEST", "Share document is invalid", result.error.issues.map((issue) => ({
      path: issue.path.join("."), message: issue.message,
    })));
  }
  return result.data;
}

export function generateSlug(name: string): string {
  const slug = name.normalize("NFKD")
    .replace(/\p{M}+/gu, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 40)
    .replace(/-+$/g, "");
  return slug || "layout";
}
