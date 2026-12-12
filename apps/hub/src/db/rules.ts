import type { DatabaseSync } from 'node:sqlite';

import type { HouseRule, Rule } from '@renaissance/core/rules';

interface Row {
  id: number;
  profile: string;
  text: string;
  created_at: string;
}

const toRule = (r: Row): Rule => ({
  id: r.id,
  profile: r.profile,
  text: r.text,
  createdAt: r.created_at,
});

/**
 * Household rules (F80). Every write names the profile it acts for, so a member can never change
 * another member's rule; `house` is the admin's read-only view of everyone's.
 */
export function ruleStore(db: DatabaseSync) {
  const insert = db.prepare(
    'INSERT INTO rules (profile, text, created_at) VALUES (?, ?, ?) RETURNING *',
  );
  const byProfile = db.prepare('SELECT * FROM rules WHERE profile = ? ORDER BY id');
  const countFor = db.prepare('SELECT COUNT(*) AS n FROM rules WHERE profile = ?');
  const others = db.prepare(
    'SELECT r.*, p.name AS profile_name FROM rules r JOIN profiles p ON p.id = r.profile WHERE r.profile <> ? ORDER BY p.name, r.id',
  );
  const edit = db.prepare('UPDATE rules SET text = ? WHERE id = ? AND profile = ? RETURNING *');
  const remove = db.prepare('DELETE FROM rules WHERE id = ? AND profile = ? RETURNING *');
  return {
    add(profile: string, text: string, now = new Date()): Rule {
      return toRule(insert.get(profile, text, now.toISOString()) as unknown as Row);
    },
    list(profile: string): Rule[] {
      return (byProfile.all(profile) as unknown as Row[]).map(toRule);
    },
    count(profile: string): number {
      return (countFor.get(profile) as unknown as { n: number }).n;
    },
    /** Everyone else's rules, by name: the admin's read-only house view beside their own. */
    house(except: string): HouseRule[] {
      return (others.all(except) as unknown as (Row & { profile_name: string })[]).map((r) => ({
        ...toRule(r),
        profileName: r.profile_name,
      }));
    },
    /** Rewords the profile's own rule; undefined when the id is not theirs. */
    edit(id: number, profile: string, text: string): Rule | undefined {
      const row = edit.get(text, id, profile) as unknown as Row | undefined;
      return row ? toRule(row) : undefined;
    },
    remove(id: number, profile: string): Rule | undefined {
      const row = remove.get(id, profile) as unknown as Row | undefined;
      return row ? toRule(row) : undefined;
    },
  };
}
export type RuleStore = ReturnType<typeof ruleStore>;
