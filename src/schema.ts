import { z } from "zod";
import { AppError } from "./errors";
import { GAME_STATS_METRICS, GEOMETRY_ONLY_WIDGET_TYPES, type ShareDocumentV3 } from "./types";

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

const widgetGeometrySchema = {
  id: z.string().min(1).max(128).regex(/^[A-Za-z0-9_-]+$/),
  x: coordinate(0, 10000),
  y: coordinate(0, 10000),
  w: coordinate(1, 12),
  h: coordinate(1, 1000),
};

const geometryOnlyWidgetSchema = z.object({
  ...widgetGeometrySchema,
  type: z.enum(GEOMETRY_ONLY_WIDGET_TYPES),
}).strict();

const HERO_IDS = new Set([
  1, 2, 3, 4, 6, 7, 8, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20, 21, 25, 27, 31, 35, 38, 39, 47, 48, 49,
  50, 51, 52, 53, 54, 56, 57, 58, 59, 60, 61, 62, 63, 64, 65, 66, 67, 68, 69, 70, 71, 72, 73, 74, 75,
]);

const heroIdsSchema = z.array(z.number().int().refine((id) => HERO_IDS.has(id), { message: "Unknown hero ID" })).min(1).max(8)
  .superRefine((heroIds, context) => {
    const seen = new Set<number>();
    heroIds.forEach((heroId, index) => {
      if (seen.has(heroId)) context.addIssue({ code: "custom", path: [index], message: "Hero IDs must be unique" });
      seen.add(heroId);
    });
  });

const timeSeriesFilterSettingsSchema = z.object({
  minUnixTimestamp: z.number().positive().safe().int(),
  minAverageBadge: coordinate(0, 116),
  maxAverageBadge: coordinate(0, 116),
}).strict().superRefine((settings, context) => {
  if (settings.minAverageBadge > settings.maxAverageBadge) {
    context.addIssue({ code: "custom", path: ["minAverageBadge"], message: "Minimum average badge must not exceed maximum average badge" });
  }
});

const chartSettingsSchema = timeSeriesFilterSettingsSchema.safeExtend({
  heroIds: heroIdsSchema,
});

const gameStatsSettingsSchema = timeSeriesFilterSettingsSchema.safeExtend({
  metrics: z.array(z.enum(GAME_STATS_METRICS)).min(1).max(8)
    .superRefine((metrics, context) => {
      const seen = new Set<string>();
      metrics.forEach((metric, index) => {
        if (seen.has(metric)) context.addIssue({ code: "custom", path: [index], message: "Metrics must be unique" });
        seen.add(metric);
      });
    }),
});

const heroWinrateOverTimeWidgetSchema = z.object({
  ...widgetGeometrySchema,
  type: z.literal("hero-winrate-over-time"),
  settings: chartSettingsSchema,
}).strict();

const totalMatchesOverTimeWidgetSchema = z.object({
  ...widgetGeometrySchema,
  type: z.literal("total-matches-over-time"),
  settings: gameStatsSettingsSchema,
}).strict();

const widgetSchema = z.discriminatedUnion("type", [geometryOnlyWidgetSchema, heroWinrateOverTimeWidgetSchema, totalMatchesOverTimeWidgetSchema]);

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
    version: z.literal(3),
    pages: z.array(pageSchema).min(1).max(64),
  }).strict(),
}).strict();

export function validateShareDocument(input: unknown): ShareDocumentV3 {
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
