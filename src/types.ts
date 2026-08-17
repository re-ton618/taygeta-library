export const WIDGET_TYPES = [
  "telemetry-snapshot",
  "rank-distribution",
  "na-leaderboard",
  "hero-popularity",
  "hero-winrate",
  "item-popularity",
  "item-winrate",
] as const;

export type DashboardPanelType = (typeof WIDGET_TYPES)[number];

export type ShareDocumentV2 = {
  name: string;
  profile: {
    version: 2;
    pages: Array<{
      title: string;
      widgets: Array<{
        id: string;
        type: DashboardPanelType;
        x: number;
        y: number;
        w: number;
        h: number;
      }>;
    }>;
  };
};

export type ShareMetadata = {
  createdAt: string;
  rawBytes: number;
  compressedBytes: number;
  version: 2;
  name: string;
  slug: string;
};

export type StoredShare = {
  id: string;
  document: ShareDocumentV2;
  metadata: ShareMetadata;
};

export type ViewedShare = StoredShare & { views: number };

export type PopularShare = {
  id: string;
  metadata: ShareMetadata;
  views: number;
};
