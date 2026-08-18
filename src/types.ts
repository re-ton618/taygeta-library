export const GEOMETRY_ONLY_WIDGET_TYPES = [
  "telemetry-snapshot",
  "rank-distribution",
  "na-leaderboard",
  "hero-popularity",
  "hero-winrate",
  "item-popularity",
  "item-winrate",
  "popular-layouts",
] as const;

export type GeometryOnlyWidgetType = (typeof GEOMETRY_ONLY_WIDGET_TYPES)[number];

type ShareWidgetGeometry = {
  id: string;
  x: number;
  y: number;
  w: number;
  h: number;
};

export type GeometryOnlyWidget = ShareWidgetGeometry & {
  type: GeometryOnlyWidgetType;
};

export type HeroWinrateOverTimeWidget = ShareWidgetGeometry & {
  type: "hero-winrate-over-time";
  settings: {
    heroIds: number[];
    minUnixTimestamp: number;
    minAverageBadge: number;
    maxAverageBadge: number;
  };
};

export type ShareWidget = GeometryOnlyWidget | HeroWinrateOverTimeWidget;

export type ShareDocumentV3 = {
  name: string;
  profile: {
    version: 3;
    pages: Array<{
      title: string;
      widgets: ShareWidget[];
    }>;
  };
};

export type ShareMetadata = {
  createdAt: string;
  rawBytes: number;
  compressedBytes: number;
  version: 3;
  name: string;
  slug: string;
};

export type StoredShare = {
  id: string;
  document: ShareDocumentV3;
  metadata: ShareMetadata;
};

export type ViewedShare = StoredShare & { views: number };

export type PopularShare = {
  id: string;
  metadata: ShareMetadata;
  views: number;
};
