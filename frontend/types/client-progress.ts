export type ClientProgressRange = "4w" | "3m" | "all";

export type ClientProgressStatus = "reg" | "on" | "late" | "miss";

export interface ClientProgressRatings {
  diet?: number | null;
  training?: number | null;
  sleep?: number | null;
  recovery?: number | null;
}

export interface ClientProgressPhoto {
  id: string | number;
  url: string;
  angle: "front" | "side" | "back" | "other";
  date: string;
  weight?: number | null;
  source: "registration" | "update";
  updateId?: number | null;
}

export interface ClientProgressWeek {
  date: string;
  status: ClientProgressStatus;
  weight?: number | null;
  score?: number | null;
  ratings?: ClientProgressRatings;
  photos?: ClientProgressPhoto[];
  note?: string | null;
  updateId?: number | null;
  submittedAt?: string | null;
  answers?: Array<{ step: string; label: string; type: string; value: unknown }>;
}

export interface ClientProgressMeasurement {
  key: "waist" | "chest" | "hips" | "arm" | "bodyFat";
  label: string;
  unit: "cm" | "%";
  initial?: number | null;
  current?: number | null;
  delta: number | null;
}

export interface ClientProgressRecord {
  exercise: string;
  weightKg: number;
  reps?: number | null;
  date: string;
  improvementKg?: number | null;
}

export interface ClientProgressTrainingMonth {
  month: string;
  volumeKg: number;
  completedWorkouts: number;
}

export interface ClientProgressStats {
  targetWeight?: number | null;
  completedWorkouts: number;
  averageWorkoutsPerWeek: number;
  expectedUpdates: number;
  submittedUpdates: number;
  latestUpdate?: ClientProgressWeek | null;
}

export interface ClientProgressResponse {
  range: ClientProgressRange;
  weeks: ClientProgressWeek[];
  measurements: ClientProgressMeasurement[];
  photos: ClientProgressPhoto[];
  prs: ClientProgressRecord[];
  trainingMonths: ClientProgressTrainingMonth[];
  stats: ClientProgressStats;
}
