import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Family } from '../src/aula/family.js';
import { alreadyAnswered, respondBody, seatsFor, toInvitation, type RawInvitationEvent } from '../src/aula/invitations.js';
import { createServer, writeSetting } from '../src/server.js';
import { saveRecord } from '../src/store/tokens.js';
import { FakeFetch, json } from './helpers/fake-fetch.js';

const family: Family = {
  guardianName: 'Forælder',
  guardianProfileIds: [900],
  institutionCodes: ['G1'],
  children: [{ id: 101, name: 'Ørn Eksempel', firstName: 'Ørn' }],
  widgets: [],
};
const label = () => 'Ørn';

// The shape the Aula web app reads from calendar.getEventById (December 2026).
function event(over: Partial<RawInvitationEvent> = {}, response: string | null = 'waiting'): RawInvitationEvent {
  return {
    id: 555,
    title: 'Juleforældrekaffe',
    type: 'event',
    startDateTime: '2026-12-10T14:00:00+00:00',
    endDateTime: '2026-12-10T15:30:00+00:00',
    responseRequired: true,
    responseDeadline: '2026-12-07T08:00:00+00:00',
    isDeadlineExceeded: false,
    doRequestNumberOfParticipants: true,
    maximumNumberOfParticipants: 40,
    actualNumberOfParticipants: 12,
    belongsToProfiles: [101, 900],
    invitees: [
      { instProfile: { id: 900, role: 'guardian' }, responseType: response, numberOfAdultParticipants: null, numberOfChildParticipants: null },
      { instProfile: { id: 901, role: 'guardian' }, responseType: 'accepted', numberOfAdultParticipants: 2, numberOfChildParticipants: 1 },
    ],
    primaryResource: { displayName: 'Nabohuset' },
    creator: { fullName: 'Pædagog' },
    ...over,
  };
}

describe('invitations', () => {
  it('reads the account own invitee, in local time', () => {
    const inv = toInvitation(event(), family, label)!;
    expect(inv).toMatchObject({ id: 555, start: '2026-12-10 15:00', deadline: '2026-12-07 09:00', response: null, seatsAsked: true, seatsLeft: 28, where: 'Nabohuset', about: ['Ørn'] });
  });

  it('is no invitation when the account is not among the invitees', () => {
    expect(toInvitation(event({ invitees: [{ instProfile: { id: 1 }, responseType: 'waiting' }] }), family, label)).toBeNull();
  });

  it('counts the account own seats as free when it already accepted', () => {
    const e = event();
    e.invitees![0] = { instProfile: { id: 900 }, responseType: 'accepted', numberOfAdultParticipants: 1, numberOfChildParticipants: 2 };
    expect(toInvitation(e, family, label)).toMatchObject({ response: 'accepted', adults: 1, children: 2, seatsLeft: 31 });
  });

  it('takes one adult by default when Aula asks how many, and refuses too many', () => {
    const inv = toInvitation(event(), family, label)!;
    expect(seatsFor(inv, 'attend', {})).toEqual({ adults: 1, children: 0 });
    expect(seatsFor(inv, 'attend', { children: 2 })).toEqual({ adults: 0, children: 2 });
    expect(seatsFor(inv, 'decline', { adults: 3 })).toEqual({ adults: 0, children: 0 });
    expect(() => seatsFor(inv, 'attend', { adults: 0, children: 0 })).toThrow(/at least one/);
    expect(() => seatsFor(inv, 'attend', { adults: 20, children: 20 })).toThrow(/28 seats left/);
  });

  it('sends the body Aula app sends', () => {
    expect(respondBody(555, 'attend', { adults: 1, children: 2 })).toEqual({
      eventId: 555,
      responseType: 'accepted',
      occurrenceDateTime: null,
      numberOfAdultParticipants: 1,
      numberOfChildParticipants: 2,
      activeGroupHomeId: null,
    });
    expect(respondBody(555, 'decline', { adults: 0, children: 0 })).toMatchObject({ responseType: 'declined', numberOfAdultParticipants: null });
  });

  it('knows when the answer is already given', () => {
    const e = event({}, 'accepted');
    e.invitees![0]!.numberOfAdultParticipants = 1;
    const inv = toInvitation(e, family, label)!;
    expect(alreadyAnswered(inv, 'attend', { adults: 1, children: 0 })).toBe(true);
    expect(alreadyAnswered(inv, 'attend', { adults: 2, children: 0 })).toBe(false);
    expect(alreadyAnswered(inv, 'decline', { adults: 0, children: 0 })).toBe(false);
  });
});

describe('AULA_ENABLE_WRITE', () => {
  it('takes all, none, or a list of write tool names', () => {
    expect(writeSetting('1')).toEqual({ writeEnabled: true });
    expect(writeSetting('0')).toEqual({ writeEnabled: false });
    expect(writeSetting(undefined)).toEqual({ writeEnabled: false });
    expect(writeSetting('aula_answer_invitation, nonsense')).toEqual({ writeEnabled: true, writeOnly: ['aula_answer_invitation'] });
    expect(writeSetting('nonsense')).toEqual({ writeEnabled: false });
  });
});

// ---- through the MCP server, against a fake Aula -----------------------------------------------------------------

const ok = (data: unknown) => json({ status: { code: 0, message: 'OK' }, data });
const method = (u: URL) => u.searchParams.get('method');

function fakeAula(state: { response: string | null; adults?: number; deadlinePassed?: boolean }) {
  const f = new FakeFetch()
    .on('GET', (u) => method(u) === 'profiles.getProfilesByLogin', () =>
      ok({ profiles: [{ displayName: 'Forælder', institutionProfiles: [{ id: 900, institutionCode: 'G1' }], children: [{ id: 101, name: 'Ørn Eksempel', institutionProfile: { institutionCode: 'G1' } }] }] }),
    )
    .on('GET', (u) => method(u) === 'profiles.getProfileContext', () => ok({ userId: 77, pageConfiguration: { widgetConfigurations: [] } }))
    .on('POST', (u) => method(u) === 'calendar.getEventsByProfileIdsAndResourceIds', () =>
      ok([
        { id: 555, type: 'event', title: 'Juleforældrekaffe', responseRequired: true, startDateTime: '2026-12-10T14:00:00+00:00', belongsToProfiles: [900] },
        { id: 556, type: 'event', title: 'Skovtur', responseRequired: false, startDateTime: '2026-12-11T08:00:00+00:00', belongsToProfiles: [101] },
      ]),
    )
    .on('GET', (u) => method(u) === 'calendar.getEventById', () => {
      const e = event({ isDeadlineExceeded: !!state.deadlinePassed }, state.response);
      e.invitees![0]!.numberOfAdultParticipants = state.adults ?? null;
      return ok(e);
    })
    .on('POST', (u) => method(u) === 'calendar.respondToSimpleEvent', (r) => {
      const body = JSON.parse(r.body);
      state.response = body.responseType;
      state.adults = body.numberOfAdultParticipants ?? undefined;
      return ok(null);
    });
  f.install();
  return f;
}

async function connect(env: string) {
  const server = createServer(writeSetting(env));
  const client = new Client({ name: 'test', version: '0' });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(a), client.connect(b)]);
  return client;
}

const text = (res: { content: unknown }) => (res.content as Array<{ text: string }>)[0]!.text;
const posts = (f: FakeFetch) => f.calls.filter((c) => method(c.url) === 'calendar.respondToSimpleEvent');

beforeEach(async () => {
  vi.stubEnv('AULA_MCP_DIR', await mkdtemp(join(tmpdir(), 'aula-mcp-inv-')));
  vi.stubEnv('AULA_MCP_KEY', 'c'.repeat(64));
  const now = Math.floor(Date.now() / 1000);
  await saveRecord({ version: 1, username: 'parent01', tokens: { access_token: 'acc', refresh_token: 'ref', expires_at: now + 3600, obtained_at: now }, saved_at: now });
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

describe('aula_answer_invitation', () => {
  it('registers only the write tools named in the allow list', async () => {
    const names = (await (await connect('aula_answer_invitation')).listTools()).tools.map((t) => t.name);
    expect(names).toContain('aula_answer_invitation');
    expect(names).toContain('aula_invitations');
    expect(names).not.toContain('aula_report_sick');
    expect(names).not.toContain('aula_set_pickup');
    expect(names).not.toContain('aula_mark_read');
  });

  it('lists what waits for an answer, as json too', async () => {
    fakeAula({ response: 'waiting' });
    const c = await connect('0');
    const res = await c.callTool({ name: 'aula_invitations', arguments: { format: 'json' } });
    const data = JSON.parse(text(res));
    expect(data.invitations).toHaveLength(1);
    expect(data.invitations[0]).toMatchObject({ id: 555, title: 'Juleforældrekaffe', response: null, deadline: '2026-12-07 09:00' });
    expect(text(await c.callTool({ name: 'aula_invitations', arguments: {} }))).toContain('#555 Juleforældrekaffe');
  });

  it('attends with one adult, then sends nothing the second time', async () => {
    const f = fakeAula({ response: 'waiting' });
    const c = await connect('aula_answer_invitation');
    const first = await c.callTool({ name: 'aula_answer_invitation', arguments: { eventId: 555, answer: 'attend' } });
    expect(first.isError).toBeFalsy();
    expect(text(first)).toContain('Answered #555 Juleforældrekaffe (2026-12-10 15:00): attending (1 adult). Aula now shows: attending (1 adult).');
    expect(posts(f)).toHaveLength(1);
    expect(JSON.parse(posts(f)[0]!.body)).toEqual({
      eventId: 555,
      responseType: 'accepted',
      occurrenceDateTime: null,
      numberOfAdultParticipants: 1,
      numberOfChildParticipants: null,
      activeGroupHomeId: null,
    });
    const again = await c.callTool({ name: 'aula_answer_invitation', arguments: { eventId: 555, answer: 'attend' } });
    expect(text(again)).toContain('Already answered #555');
    expect(posts(f)).toHaveLength(1);
  });

  it('refuses after the deadline and sends nothing', async () => {
    const f = fakeAula({ response: 'waiting', deadlinePassed: true });
    const res = await (await connect('aula_answer_invitation')).callTool({ name: 'aula_answer_invitation', arguments: { eventId: 555, answer: 'decline' } });
    expect(res.isError).toBe(true);
    expect(text(res)).toMatch(/deadline .* has passed/);
    expect(posts(f)).toHaveLength(0);
  });

  it('says so when Aula does not show the answer afterwards', async () => {
    const state = { response: 'waiting' as string | null };
    new FakeFetch()
      .on('GET', (u) => method(u) === 'profiles.getProfilesByLogin', () =>
        ok({ profiles: [{ institutionProfiles: [{ id: 900 }], children: [{ id: 101, name: 'Ørn Eksempel' }] }] }),
      )
      .on('GET', (u) => method(u) === 'profiles.getProfileContext', () => ok({}))
      .on('GET', (u) => method(u) === 'calendar.getEventById', () => ok(event({}, state.response)))
      .on('POST', (u) => method(u) === 'calendar.respondToSimpleEvent', () => ok(null))
      .install();
    const res = await (await connect('aula_answer_invitation')).callTool({ name: 'aula_answer_invitation', arguments: { eventId: 555, answer: 'decline' } });
    expect(res.isError).toBe(true);
    expect(text(res)).toContain('now shows: not answered');
  });
});
