/**
 * The CarPlay module (F52): iOS only. On a platform without it (Android, web, Jest) `RenaissanceCarPlay`
 * is null and nothing in the app talks to a car.
 */
import { requireOptionalNativeModule } from 'expo';

/** A row as core's `CarRow`, with the server image already turned into a URL. */
export interface NativeCarRow {
  id: string;
  text: string;
  detail?: string;
  imageUrl?: string;
  symbol?: string;
  disclosure?: boolean;
  playing?: boolean;
}

export interface NativeCarList {
  id: string;
  title: string;
  /** A system icon for a tab. */
  symbol?: string;
  rows: NativeCarRow[];
  emptyTitle?: string;
  emptyDetail?: string;
}

export interface CarState {
  connected: boolean;
  /** How many rows a list may hold in this car (`CPListTemplate.maximumItemCount`). */
  maxItems: number;
  maxSections: number;
  maxTabs: number;
  depth: number;
}

export interface CarEvents {
  onConnect: (state: CarState) => void;
  onDisconnect: () => void;
  onSelect: (event: { listId: string; rowId: string }) => void;
  onPop: (event: { listId: string }) => void;
  onUpNext: () => void;
}

export interface RenaissanceCarPlayModule {
  state(): Promise<CarState>;
  setTabs(tabs: NativeCarList[]): Promise<void>;
  pushList(list: NativeCarList): Promise<void>;
  updateList(list: NativeCarList): Promise<void>;
  popToRoot(): Promise<void>;
  showNowPlaying(): Promise<void>;
  configureNowPlaying(upNextTitle: string): Promise<void>;
  finishSelect(listId: string, rowId: string): Promise<void>;
  addListener<E extends keyof CarEvents>(event: E, listener: CarEvents[E]): { remove(): void };
}

export const RenaissanceCarPlay =
  requireOptionalNativeModule<RenaissanceCarPlayModule>('RenaissanceCarPlay');
