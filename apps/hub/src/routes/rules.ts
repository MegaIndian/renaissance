/**
 * /rules (F80): a person's standing preferences in their own words. `GET /rules` lists the
 * caller's own, `POST` adds one, `PATCH /rules/:id` rewords one, `DELETE /rules/:id` removes one
 * (how a `set_rule` card and the rules screen undo). Only the caller's own rules are ever changed;
 * `GET /rules/house` lets an admin read everyone else's, and nobody can change another's.
 */
import { RULES_MAX, RuleInput } from '@renaissance/core/rules';
import type { Rule } from '@renaissance/core/rules';
import type { FastifyInstance } from 'fastify';

import type { Authenticator } from '../auth/authenticator.js';
import { requireAdmin, requireProfile } from '../auth/plugin.js';
import type { Stores } from '../db/index.js';
import { ruleUses } from '../fetch/rules.js';

const ID = /^\d{1,12}$/;

/** A rule with where the hub uses it, as the rules screen shows it. */
const withUses = <T extends Rule>(rule: T): T => ({ ...rule, applies: ruleUses(rule.text) });

export async function ruleRoutes(
  app: FastifyInstance,
  deps: { authenticator: Authenticator; stores: Stores },
): Promise<void> {
  const guard = requireProfile(deps.authenticator);
  const { rules } = deps.stores;
  app.get('/rules', { preHandler: guard }, async (request) =>
    rules.list(request.profile!.id).map(withUses),
  );
  app.get('/rules/house', { preHandler: [guard, requireAdmin] }, async (request) =>
    rules.house(request.profile!.id).map(withUses),
  );
  app.post('/rules', { preHandler: guard }, async (request, reply) => {
    const parsed = RuleInput.safeParse(request.body);
    if (!parsed.success) return reply.code(400).send({ error: 'invalid_rule' });
    const profile = request.profile!.id;
    if (rules.count(profile) >= RULES_MAX) return reply.code(409).send({ error: 'too_many_rules' });
    return reply.code(201).send(withUses(rules.add(profile, parsed.data.text)));
  });
  app.patch<{ Params: { id: string } }>(
    '/rules/:id',
    { preHandler: guard },
    async (request, reply) => {
      if (!ID.test(request.params.id)) return reply.code(404).send({ error: 'not_found' });
      const parsed = RuleInput.safeParse(request.body);
      if (!parsed.success) return reply.code(400).send({ error: 'invalid_rule' });
      const edited = rules.edit(Number(request.params.id), request.profile!.id, parsed.data.text);
      if (!edited) return reply.code(404).send({ error: 'not_found' });
      return withUses(edited);
    },
  );
  app.delete<{ Params: { id: string } }>(
    '/rules/:id',
    { preHandler: guard },
    async (request, reply) => {
      if (!ID.test(request.params.id)) return reply.code(404).send({ error: 'not_found' });
      const removed = rules.remove(Number(request.params.id), request.profile!.id);
      if (!removed) return reply.code(404).send({ error: 'not_found' });
      return removed;
    },
  );
}
