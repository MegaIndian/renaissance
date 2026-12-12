import type { IncomingMessage, ServerResponse } from 'node:http';

export const STANDIN_KEY: string;
export const DEFAULT_PORT: number;
export const EDIT_KEYS: string[];
export const COVER_HOSTS: string[];
export const PICKED_COVER: string;
export function coverUrl(text: string): string | null;
export function tokenOf(req: IncomingMessage): string | undefined;
export function createEditStandin(options: {
  target: string;
  readToken: () => Promise<string>;
  fetch?: typeof fetch;
  role?: 'admin' | 'member';
  log?: (line: string) => void;
}): {
  handle(req: IncomingMessage, res: ServerResponse): Promise<void>;
  edits: Map<string, Record<string, unknown>>;
  covers: Map<string, { type: string; bytes: Buffer; tag: string } | null>;
};
export function demoSession(options: {
  target: string;
  user: string;
  password: string;
  fetch?: typeof fetch;
}): () => Promise<string>;
