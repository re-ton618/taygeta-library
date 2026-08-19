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

export const GAME_STATS_METRICS = [
  "total_matches",
  "total_players",
  "team0_wins",
  "team1_wins",
  "avg_duration_s",
  "avg_kills",
  "avg_deaths",
  "avg_assists",
  "avg_kd_ratio",
  "avg_net_worth",
  "avg_last_hits",
  "avg_denies",
  "avg_player_damage",
  "avg_player_damage_taken",
  "avg_boss_damage",
  "avg_player_healing",
  "avg_accuracy",
  "avg_crit_rate",
  "avg_ending_level",
  "avg_gold_player",
  "avg_gold_player_orbs",
  "avg_gold_lane_creep",
  "avg_gold_lane_creep_orbs",
  "avg_gold_neutral_creep",
  "avg_gold_neutral_creep_orbs",
  "avg_gold_boss",
  "avg_gold_boss_orb",
  "avg_gold_treasure",
  "avg_gold_denied",
  "avg_gold_death_loss",
  "avg_creep_damage",
  "avg_neutral_damage",
  "avg_self_healing",
  "avg_damage_mitigated",
  "avg_damage_absorbed",
  "avg_heal_prevented",
  "avg_creep_kills",
  "avg_neutral_kills",
  "avg_possible_creeps",
  "avg_max_health",
  "avg_weapon_power",
  "avg_tech_power",
  "avg_first_mid_boss_time_s",
  "avg_first_objective_destroyed_time_s",
  "mid_boss_kill_rate",
  "abandon_rate",
] as const;

export type GeometryOnlyWidgetType = (typeof GEOMETRY_ONLY_WIDGET_TYPES)[number];
export type GameStatsMetric = (typeof GAME_STATS_METRICS)[number];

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

export type TotalMatchesOverTimeWidget = ShareWidgetGeometry & {
  type: "total-matches-over-time";
  settings: {
    metrics: GameStatsMetric[];
    minUnixTimestamp: number;
    minAverageBadge: number;
    maxAverageBadge: number;
  };
};

export type ShareWidget = GeometryOnlyWidget | HeroWinrateOverTimeWidget | TotalMatchesOverTimeWidget;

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
