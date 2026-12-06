/**
 * Event invitations: events that ask this account for an answer (Deltager /
 * Deltager ikke), and the answer itself.
 *
 * Read from Aula's own web app (www.aula.dk/portal, December 2026):
 *   - `calendar.getEventById` lists `invitees`, each with `instProfile.id` and
 *     its `responseType` (waiting, accepted, declined, tentative, blocked) and
 *     seats (`numberOfAdultParticipants`, `numberOfChildParticipants`).
 *   - The account is invited when one of its own institution profiles (the
 *     guardian's, not the children's) is among the invitees. The app answers
 *     only then, and only for that profile: there is no child to choose.
 *   - The answer is `calendar.respondToSimpleEvent` with `{eventId,
 *     responseType, occurrenceDateTime, numberOfAdultParticipants,
 *     numberOfChildParticipants, activeGroupHomeId}`. Meetings with time slots
 *     (skole-hjem-samtaler) use other calls and are refused here, as are
 *     repeating events (the app asks "this one or the series").
 *   - When `doRequestNumberOfParticipants` is set, accepting needs at least one
 *     seat, and the seats may not exceed `maximumNumberOfParticipants` minus
 *     those already taken.
 */

import { InputError } from '../errors.js';
import type { AulaClient } from './client.js';
import type { Child, Family } from './family.js';
import { htmlToText, oneLine } from './text.js';
import { localDateTime } from './time.js';

export type Response = 'accepted' | 'declined' | 'tentative' | 'blocked';
export type Answer = 'attend' | 'decline';

interface RawInvitee {
  instProfile?: { id?: number; fullName?: string; role?: string } | null;
  responseType?: string | null;
  numberOfAdultParticipants?: number | null;
  numberOfChildParticipants?: number | null;
}

export interface RawInvitationEvent {
  id?: number;
  title?: string;
  type?: string;
  startDateTime?: string;
  endDateTime?: string;
  allDay?: boolean;
  responseRequired?: boolean;
  responseDeadline?: string | null;
  isDeadlineExceeded?: boolean;
  doRequestNumberOfParticipants?: boolean;
  maximumNumberOfParticipants?: number | null;
  actualNumberOfParticipants?: number | null;
  invitees?: RawInvitee[] | null;
  invitedGroups?: Array<{ name?: string }> | null;
  belongsToProfiles?: number[];
  repeating?: unknown;
  timeSlot?: unknown;
  primaryResource?: { name?: string; displayName?: string } | null;
  primaryResourceText?: string | null;
  creator?: { fullName?: string; name?: string } | null;
  creatorName?: string;
  description?: { html?: string } | string | null;
}

export interface Invitation {
  id: number;
  title: string;
  start: string;
  end?: string;
  allDay: boolean;
  /** Copenhagen local, YYYY-MM-DD HH:mm. */
  deadline?: string;
  deadlinePassed: boolean;
  /** This account's current answer; null while it waits for one. */
  response: Response | null;
  adults: number;
  children: number;
  /** Aula asks how many adults and children come. */
  seatsAsked: boolean;
  /** Seats left for this account, counting its own current seats as free; absent when unlimited. */
  seatsLeft?: number;
  repeating: boolean;
  timeslots: boolean;
  where?: string;
  from?: string;
  invited?: string;
  /** The children the event belongs to, by label. */
  about: string[];
  description?: string;
}

const RESPONSES = new Set<Response>(['accepted', 'declined', 'tentative', 'blocked']);

/** The invitee entry that is this account's own (one of the guardian's institution profiles). */
function own(e: RawInvitationEvent, family: Family): RawInvitee | undefined {
  const mine = new Set(family.guardianProfileIds);
  return (e.invitees ?? []).find((i) => typeof i.instProfile?.id === 'number' && mine.has(i.instProfile.id));
}

/** The invitation this account holds in an event, or null when it is not invited to answer. */
export function toInvitation(e: RawInvitationEvent, family: Family, label: (c: Child) => string): Invitation | null {
  const me = own(e, family);
  if (!me || typeof e.id !== 'number') return null;
  const start = localDateTime(e.startDateTime);
  if (!start) return null;
  const raw = (me.responseType ?? '').toLowerCase();
  const response = RESPONSES.has(raw as Response) ? (raw as Response) : null;
  const adults = response === 'accepted' ? Math.max(0, me.numberOfAdultParticipants ?? 0) : 0;
  const children = response === 'accepted' ? Math.max(0, me.numberOfChildParticipants ?? 0) : 0;
  const max = e.maximumNumberOfParticipants ?? 0;
  const byId = new Map(family.children.map((c) => [c.id, c]));
  const desc = typeof e.description === 'string' ? e.description : e.description?.html;
  const where = e.primaryResource?.displayName || e.primaryResource?.name || e.primaryResourceText || '';
  const from = e.creator?.fullName || e.creator?.name || e.creatorName || '';
  const invited = (e.invitedGroups ?? []).map((g) => g.name).filter(Boolean).join(', ');
  const deadline = localDateTime(e.responseDeadline ?? undefined);
  return {
    id: e.id,
    title: (e.title ?? '').trim() || '(untitled)',
    start,
    ...(localDateTime(e.endDateTime) ? { end: localDateTime(e.endDateTime)! } : {}),
    allDay: !!e.allDay,
    ...(deadline ? { deadline } : {}),
    deadlinePassed: !!e.isDeadlineExceeded,
    response,
    adults,
    children,
    seatsAsked: !!e.doRequestNumberOfParticipants,
    ...(max > 0 ? { seatsLeft: Math.max(0, max - Math.max(0, e.actualNumberOfParticipants ?? 0) + adults + children) } : {}),
    repeating: e.repeating !== undefined && e.repeating !== null,
    timeslots: e.timeSlot !== undefined && e.timeSlot !== null,
    ...(where ? { where } : {}),
    ...(from ? { from } : {}),
    ...(invited ? { invited: oneLine(invited, 200) } : {}),
    about: (e.belongsToProfiles ?? []).map((id) => byId.get(id)).filter((c): c is Child => !!c).map(label),
    ...(desc ? { description: oneLine(htmlToText(desc), 600) } : {}),
  };
}

export async function getInvitationEvent(client: AulaClient, eventId: number): Promise<RawInvitationEvent> {
  return client.get<RawInvitationEvent>('calendar.getEventById', { eventId });
}

/** Why this invitation cannot be answered here, or '' when it can. */
export function cannotAnswer(inv: Invitation): string {
  if (inv.deadlinePassed) return `The deadline${inv.deadline ? ` (${inv.deadline})` : ''} has passed; Aula no longer takes an answer.`;
  if (inv.timeslots) return 'This is a meeting with time slots; pick a time in the Aula app.';
  if (inv.repeating) return 'This is a repeating event (one date or the whole series); answer it in the Aula app.';
  return '';
}

export interface Seats {
  adults?: number | undefined;
  children?: number | undefined;
}

/** The seats an answer sends: none for a decline; for attending, what was given, else 1 adult when Aula asks. */
export function seatsFor(inv: Invitation, answer: Answer, seats: Seats): { adults: number; children: number } {
  if (answer === 'decline') return { adults: 0, children: 0 };
  const adults = seats.adults ?? (inv.seatsAsked && seats.children === undefined ? 1 : 0);
  const children = seats.children ?? 0;
  const problems: string[] = [];
  if (inv.seatsAsked && adults + children === 0) problems.push('Aula asks how many come: give at least one adult or child.');
  if (inv.seatsLeft !== undefined && adults + children > inv.seatsLeft) problems.push(`Only ${inv.seatsLeft} seat${inv.seatsLeft === 1 ? '' : 's'} left.`);
  if (problems.length) throw new InputError(problems.join(' '));
  return { adults, children };
}

/** The request body Aula's own app sends for a one-off event. */
export function respondBody(eventId: number, answer: Answer, seats: { adults: number; children: number }) {
  return {
    eventId,
    responseType: answer === 'attend' ? 'accepted' : 'declined',
    occurrenceDateTime: null,
    numberOfAdultParticipants: answer === 'attend' ? seats.adults || null : null,
    numberOfChildParticipants: answer === 'attend' ? seats.children || null : null,
    activeGroupHomeId: null,
  };
}

/** True when the account's answer already is this one (same seats), so nothing needs sending. */
export function alreadyAnswered(inv: Invitation, answer: Answer, seats: { adults: number; children: number }): boolean {
  if (answer === 'decline') return inv.response === 'declined';
  return inv.response === 'accepted' && (!inv.seatsAsked || (inv.adults === seats.adults && inv.children === seats.children));
}

export function describeResponse(inv: Invitation): string {
  switch (inv.response) {
    case 'accepted':
      return `attending${inv.seatsAsked ? ` (${seatWords(inv.adults, inv.children)})` : ''}`;
    case 'declined':
      return 'not attending';
    case 'tentative':
      return 'maybe';
    case 'blocked':
      return 'blocked';
    default:
      return 'not answered';
  }
}

export function seatWords(adults: number, children: number): string {
  const parts = [];
  if (adults) parts.push(`${adults} adult${adults === 1 ? '' : 's'}`);
  if (children) parts.push(`${children} child${children === 1 ? '' : 'ren'}`);
  return parts.join(' and ') || 'no seats';
}

export function formatInvitation(inv: Invitation): string {
  const when = inv.allDay ? `${inv.start.slice(0, 10)} (all day)` : `${inv.start}${inv.end ? `-${inv.end.slice(0, 10) === inv.start.slice(0, 10) ? inv.end.slice(11) : inv.end}` : ''}`;
  const lines = [`#${inv.id} ${inv.title}`, `  When: ${when}${inv.where ? `, ${inv.where}` : ''}`];
  if (inv.about.length) lines.push(`  About: ${inv.about.join(', ')}`);
  if (inv.from) lines.push(`  From: ${inv.from}`);
  if (inv.invited) lines.push(`  Invited: ${inv.invited}`);
  lines.push(`  Answer: ${describeResponse(inv)}${inv.deadline ? `; deadline ${inv.deadline}${inv.deadlinePassed ? ' (passed)' : ''}` : ''}`);
  if (inv.seatsAsked) lines.push(`  Aula asks how many adults and children come${inv.seatsLeft !== undefined ? `; ${inv.seatsLeft} seats left` : ''}`);
  const why = cannotAnswer(inv);
  if (why) lines.push(`  Cannot be answered here: ${why}`);
  if (inv.description) lines.push(`  ${inv.description}`);
  return lines.join('\n');
}
