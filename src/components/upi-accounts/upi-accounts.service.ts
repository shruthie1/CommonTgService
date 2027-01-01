import {
  BadRequestException, ConflictException, Injectable, Logger, NotFoundException, ServiceUnavailableException,
} from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { Model } from 'mongoose';
import { randomUUID } from 'crypto';
import { UpiIdService } from '../upi-ids/upi-ids.service';
import { ClientService } from '../clients/client.service';
import { MonitorService } from '../monitor/monitor.service';
import { normUpi, upiRowKey } from '../monitor/monitor-upi';
import { fetchWithTimeout } from '../../utils/fetchWithTimeout';
import { sendBotNotice } from '../../utils/bot-notice';
import { desiredQr, homeOf, idReady, maskId, sameId, splitSuggestion, todayIst } from './upi-accounts.decide';
import { UPI_ACCOUNT_MODEL, UPI_QR_MOVE_MODEL } from './upi-accounts.schemas';
import {
  ACCOUNT_CODE, ACCOUNT_STATUSES, AccountStatus, ClientQr, ID_STATUSES, IdStatus, LIMIT_SWITCH_SHARE, PROVIDERS, Provider,
  PUSH_NOTICE_AFTER, QrChange, QrMoveRow, READY_WAIT_MS, RESERVED_UPI_KEYS, UPI_ACCOUNTS_LEASE_ID, UPI_ACCOUNTS_LEASE_MS,
  UPI_ID_SHAPE, UpiAccount, UpiAccountId, WriteResult,
} from './upi-accounts.types';

/** The native collection calls this service makes (tests run them against an in-memory copy). */
export interface Col {
  findOne(filter: object, options?: object): Promise<any>;
  find(filter: object, options?: object): { toArray(): Promise<any[]> };
  insertOne(doc: object): Promise<{ insertedId?: unknown }>;
  updateOne(filter: object, update: object, options?: object): Promise<{ matchedCount: number; modifiedCount: number }>;
  updateMany(filter: object, update: object): Promise<unknown>;
  replaceOne(filter: object, doc: object): Promise<{ matchedCount: number }>;
  countDocuments(filter: object): Promise<number>;
}

interface ClientRow { clientId: string; qrId: string | null; repl: string | null }
interface Ctx { accounts: UpiAccount[]; clients: ClientRow[] }
interface Plan {
  /** The full account list after the write (desiredQr runs on it). */
  accounts: UpiAccount[];
  /** Changed existing accounts, keyed by code, with the updatedAt they were read at. */
  saves: Array<{ next: UpiAccount; prevUpdatedAt: Date }>;
  inserts: UpiAccount[];
  register?: { code: string; upiId: string; listed: boolean };
  warnings: string[];
}

const SETACTIVEQR_TIMEOUT_MS = 15_000;
const isDuplicateKey = (e: unknown) => (e as { code?: number })?.code === 11000;
const str = (v: unknown) => (typeof v === 'string' ? v.trim() : '');

/**
 * UPI accounts (design upi/DESIGN.md 2026-12-30): accounts own UPI ids, clients have a home id, and the reconcile job
 * keeps clients.qrId on a usable id (blocked id, account off, daily limit) and brings it home when it can. An empty
 * upiAccounts collection = the feature does nothing.
 */
@Injectable()
export class UpiAccountsService {
  private readonly logger = new Logger(UpiAccountsService.name);
  private readonly owner = `${process.env.HOSTNAME || 'cms'}:${process.pid}`;

  constructor(
    @InjectModel(UPI_ACCOUNT_MODEL) private readonly accountModel: Model<any>,
    @InjectModel(UPI_QR_MOVE_MODEL) private readonly moveModel: Model<any>,
    private readonly upiIds: UpiIdService,
    private readonly clientService: ClientService,
    private readonly monitor: MonitorService,
  ) {}

  private get accountsCol(): Col { return this.accountModel.collection as unknown as Col; }
  private get movesCol(): Col { return this.moveModel.collection as unknown as Col; }
  private col(name: string): Col { return this.accountModel.db.collection(name) as unknown as Col; }

  // ---------- reads ----------

  private async loadAccounts(): Promise<UpiAccount[]> {
    const rows = await this.accountsCol.find({}, { sort: { code: 1 } }).toArray();
    return rows.map((r) => this.normAccount(r)).sort((a, b) => a.code.localeCompare(b.code));
  }

  private normAccount(r: any): UpiAccount {
    const { _id, ...rest } = r ?? {};
    void _id;
    return {
      ...rest,
      code: String(rest.code),
      name: String(rest.name ?? rest.code),
      dailyLimit: typeof rest.dailyLimit === 'number' && rest.dailyLimit > 0 ? rest.dailyLimit : null,
      limitHitOn: typeof rest.limitHitOn === 'string' ? rest.limitHitOn : null,
      ids: (Array.isArray(rest.ids) ? rest.ids : []).map((i: any) => ({
        ...i,
        upiId: String(i.upiId ?? ''),
        addedAt: new Date(i.addedAt),
        readyAt: new Date(i.readyAt ?? i.addedAt),
        homeClients: Array.isArray(i.homeClients) ? i.homeClients.filter((c: unknown) => typeof c === 'string') : [],
      })),
      updatedAt: rest.updatedAt instanceof Date ? rest.updatedAt : new Date(rest.updatedAt ?? 0),
    } as UpiAccount;
  }

  private async loadClients(): Promise<ClientRow[]> {
    const rows = await this.col('clients').find({}, { projection: { _id: 0, clientId: 1, qrId: 1, repl: 1 } }).toArray();
    return rows
      .filter((r) => typeof r?.clientId === 'string' && r.clientId)
      .map((r) => ({ clientId: r.clientId, qrId: typeof r.qrId === 'string' && r.qrId ? r.qrId : null, repl: typeof r.repl === 'string' && r.repl ? r.repl : null }));
  }

  private toQr(clients: ClientRow[]): ClientQr[] { return clients.map(({ clientId, qrId }) => ({ clientId, qrId })); }

  /** Today's ₹ per normalised id from the monitor fold (confirmed + likely). null = read failed. */
  private async todayMoney(): Promise<{ byKey: Record<string, number> } | null> {
    try {
      const m = await this.monitor.upiMoneyByIdAndClient('today');
      return { byKey: m.byKey };
    } catch (err) {
      this.logger.warn(`upi-accounts kind=money_read_failed err=${String((err as Error)?.message ?? err).replace(/\S*@\S*/g, '<id>').slice(0, 200)}`);
      return null;
    }
  }

  private static idRupees(money: { byKey: Record<string, number> }, upiId: string): number {
    return money.byKey[upiRowKey(normUpi(upiId))] ?? 0;
  }

  /** GET /upi-accounts. Read only; money null when the fold is unavailable. */
  async overview(now = Date.now()) {
    const today = todayIst(now);
    const [accounts, clients, moves] = await Promise.all([
      this.loadAccounts(),
      this.loadClients(),
      this.movesCol.find({}, { sort: { at: -1 }, limit: 20 }).toArray(),
    ]);
    const warnings: string[] = [];
    const money = accounts.length ? await this.todayMoney() : { byKey: {} };
    if (!money) warnings.push('money read failed: today ₹ unknown, limits unchanged');
    const current = (upiId: string) => clients.filter((c) => sameId(c.qrId, upiId)).map((c) => c.clientId);
    const out = accounts.map((a) => {
      const ids = a.ids.map((i) => ({
        upiId: i.upiId, status: i.status, addedAt: i.addedAt, readyAt: i.readyAt, ready: idReady(i, now),
        homeClients: i.homeClients, currentClients: current(i.upiId),
        todayRupees: money ? UpiAccountsService.idRupees(money, i.upiId) : null,
      }));
      return {
        code: a.code, name: a.name, provider: a.provider, status: a.status, dailyLimit: a.dailyLimit,
        switchAt: a.dailyLimit ? Math.round(a.dailyLimit * LIMIT_SWITCH_SHARE) : null,
        limitHit: a.limitHitOn === today,
        todayRupees: money ? ids.reduce((s, i) => s + (i.todayRupees ?? 0), 0) : null,
        ids,
      };
    });
    const unassigned = clients.filter((c) => !homeOf(accounts, c.clientId)).map((c) => ({ clientId: c.clientId, qrId: c.qrId }));
    if (accounts.length) {
      const d = desiredQr(accounts, this.toQr(clients), now);
      warnings.push(...d.warnings);
      const pending = await this.movesCol.countDocuments({ pushedAt: null, supersededAt: { $exists: false } });
      if (pending) warnings.push(`${pending} QR push(es) waiting for retry`);
    }
    return {
      asOf: new Date(now).toISOString(),
      today,
      accounts: out,
      unassigned,
      moves: moves.map((m: any) => ({
        clientId: m.clientId, from: m.from ?? null, to: m.to, reason: m.reason, at: m.at, pushedAt: m.pushedAt ?? null,
        attempts: m.attempts ?? 0, lastError: m.lastError ?? null,
        // set = never pushed on purpose: a newer move or a changed qrId replaced it (U9-2)
        supersededAt: m.supersededAt ?? null,
      })),
      warnings,
    };
  }

  /** GET /upi-accounts/:code/split: suggestion only, writes nothing. */
  async split(code: string) {
    const account = (await this.loadAccounts()).find((a) => a.code === str(code).toUpperCase());
    if (!account) throw new NotFoundException(`unknown account ${code}`);
    let byClient: Record<string, number>;
    try {
      byClient = (await this.monitor.upiMoneyByIdAndClient('7d')).byClient;
    } catch {
      throw new ServiceUnavailableException('7-day money unavailable');
    }
    return splitSuggestion(account, byClient);
  }

  // ---------- writes (API) ----------

  async createAccount(body: any, dryRun: boolean, now = Date.now()): Promise<WriteResult> {
    return this.write(dryRun, now, ({ accounts }) => {
      const code = str(body?.code).toUpperCase();
      if (!ACCOUNT_CODE.test(code)) throw new BadRequestException('code must be 2-8 upper-case letters or digits, starting with a letter');
      if (accounts.some((a) => a.code === code)) throw new ConflictException(`Account ${code} already exists.`);
      const name = this.name(body?.name, true)!;
      const provider = str(body?.provider) as Provider;
      if (!PROVIDERS.includes(provider)) throw new BadRequestException(`provider must be one of ${PROVIDERS.join(', ')}`);
      const status = body?.status === undefined ? 'active' : this.accountStatus(body.status);
      const dailyLimit = this.dailyLimit(body?.dailyLimit) ?? null;
      const doc: UpiAccount = { code, name, provider, status, dailyLimit, limitHitOn: null, ids: [], createdAt: new Date(now), updatedAt: new Date(now) };
      return { accounts: [...accounts, doc], saves: [], inserts: [doc], warnings: [] };
    });
  }

  async updateAccount(code: string, body: any, dryRun: boolean, now = Date.now()): Promise<WriteResult> {
    return this.write(dryRun, now, ({ accounts }) => {
      const prev = this.findAccount(accounts, code);
      const next: UpiAccount = { ...prev, updatedAt: new Date(now) };
      if (body?.name !== undefined) next.name = this.name(body.name, true)!;
      if (body?.status !== undefined) next.status = this.accountStatus(body.status);
      const limit = this.dailyLimit(body?.dailyLimit);
      if (limit !== undefined && limit !== prev.dailyLimit) {
        next.dailyLimit = limit;
        // A changed limit is judged again by the next run; the old latch described the old limit.
        next.limitHitOn = null;
      }
      return this.planReplace(accounts, prev, next);
    });
  }

  async addId(code: string, body: any, dryRun: boolean, now = Date.now()): Promise<WriteResult> {
    return this.write(dryRun, now, async ({ accounts }) => {
      const prev = this.findAccount(accounts, code);
      const upiId = str(body?.upiId);
      if (!UPI_ID_SHAPE.test(upiId)) throw new BadRequestException('upiId must look like name@handle');
      const owner = accounts.find((a) => a.ids.some((i) => sameId(i.upiId, upiId)));
      if (owner) throw new ConflictException(`This UPI id is already added to account ${owner.code}.`);
      const status = body?.status === undefined ? 'active' : this.idStatus(body.status);
      const listed = await this.isListed(upiId);
      const addedAt = new Date(now);
      const id: UpiAccountId = { upiId, status, addedAt, readyAt: listed ? addedAt : new Date(now + READY_WAIT_MS), homeClients: [] };
      const next: UpiAccount = { ...prev, ids: [...prev.ids, id], updatedAt: new Date(now) };
      const plan = this.planReplace(accounts, prev, next);
      return { ...plan, register: { code: prev.code, upiId, listed } };
    });
  }

  async setIdStatus(code: string, body: any, dryRun: boolean, now = Date.now()): Promise<WriteResult> {
    return this.write(dryRun, now, ({ accounts }) => {
      const prev = this.findAccount(accounts, code);
      const upiId = str(body?.upiId);
      const status = this.idStatus(body?.status);
      if (!prev.ids.some((i) => sameId(i.upiId, upiId))) throw new NotFoundException('unknown upiId for this account');
      const next: UpiAccount = { ...prev, ids: prev.ids.map((i) => (sameId(i.upiId, upiId) ? { ...i, status } : i)), updatedAt: new Date(now) };
      return this.planReplace(accounts, prev, next);
    });
  }

  async setAssignments(body: any, dryRun: boolean, now = Date.now()): Promise<WriteResult> {
    return this.write(dryRun, now, ({ accounts, clients }) => {
      const homes = body?.homes;
      if (!homes || typeof homes !== 'object' || Array.isArray(homes) || !Object.keys(homes).length) throw new BadRequestException('homes must be a non-empty {clientId: upiId} map');
      const known = new Set(clients.map((c) => c.clientId));
      let next: UpiAccount[] = accounts.map((a) => ({ ...a, ids: a.ids.map((i) => ({ ...i, homeClients: [...i.homeClients] })) }));
      for (const [clientId, raw] of Object.entries(homes)) {
        if (!known.has(clientId)) throw new NotFoundException(`unknown client ${clientId}`);
        const upiId = str(raw);
        const target = next.flatMap((a) => a.ids).find((i) => sameId(i.upiId, upiId));
        if (!target) throw new NotFoundException(`unknown upiId for ${clientId}`);
        if (target.status === 'retired') throw new BadRequestException(`upiId for ${clientId} is retired`);
        for (const a of next) for (const i of a.ids) i.homeClients = i.homeClients.filter((c) => c !== clientId);
        target.homeClients.push(clientId);
      }
      const homesOf = (a: UpiAccount) => JSON.stringify(a.ids.map((i) => i.homeClients));
      const changed = new Set(next.filter((a, k) => homesOf(a) !== homesOf(accounts[k])).map((a) => a.code));
      next = next.map((a, k) => (changed.has(a.code) ? { ...a, updatedAt: new Date(now) } : accounts[k]));
      const saves = next.filter((a) => changed.has(a.code))
        .map((a) => ({ next: a, prevUpdatedAt: accounts.find((p) => p.code === a.code)!.updatedAt }));
      return { accounts: next, saves, inserts: [], warnings: [] };
    });
  }

  // ---------- job ----------

  /** The 5-minute job. Empty collection: one count and done. Another holder of the lease: skipped. */
  async reconcile(now = Date.now()): Promise<Record<string, unknown>> {
    if (!(await this.accountsCol.countDocuments({}))) return { skipped: 'empty' };
    const token = await this.claimLease(now);
    if (!token) return { skipped: 'lease_held' };
    try {
      const warnings: string[] = [];
      let accounts = await this.loadAccounts();
      const limitHits = await this.checkLimits(accounts, now, warnings);
      if (limitHits.length) accounts = await this.loadAccounts();
      const clients = await this.loadClients();
      const retry = await this.retryPushes(clients, now);
      const d = desiredQr(accounts, this.toQr(clients), now);
      warnings.push(...d.warnings);
      const applied = await this.applyChanges(d.changes, clients, now, warnings);
      await this.sendNotice(accounts, applied.done, limitHits, retry.noticeFor);
      for (const w of warnings) this.logger.warn(`upi-accounts kind=warning ${w}`);
      const outcome = { moved: applied.done.length, pushFailed: applied.pushFailed, retried: retry.tried, retryOk: retry.ok, limitHits: limitHits.map((a) => a.code), warnings: warnings.length };
      this.logger.log(`upi-accounts kind=reconcile moved=${outcome.moved} pushFailed=${outcome.pushFailed} retried=${outcome.retried} retryOk=${outcome.retryOk} limitHits=${outcome.limitHits.join(',') || 'none'} warnings=${outcome.warnings}`);
      return outcome;
    } finally {
      await this.releaseLease(token, now);
    }
  }

  /** Accounts with a dailyLimit reaching LIMIT_SWITCH_SHARE of it today are latched (limitHitOn = today). */
  private async checkLimits(accounts: UpiAccount[], now: number, warnings: string[]): Promise<UpiAccount[]> {
    const today = todayIst(now);
    const open = accounts.filter((a) => a.dailyLimit && a.limitHitOn !== today);
    if (!open.length) return [];
    const money = await this.todayMoney();
    if (!money) {
      warnings.push('money read failed: daily limits unchanged this run');
      return [];
    }
    const hits: UpiAccount[] = [];
    for (const a of open) {
      const rupees = a.ids.reduce((s, i) => s + UpiAccountsService.idRupees(money, i.upiId), 0);
      if (rupees < a.dailyLimit! * LIMIT_SWITCH_SHARE) continue;
      const r = await this.accountsCol.updateOne({ code: a.code, updatedAt: a.updatedAt }, { $set: { limitHitOn: today, updatedAt: new Date(now) } });
      if (r.matchedCount !== 1) { warnings.push(`account ${a.code} changed during the limit check: next run`); continue; }
      this.logger.log(`upi-accounts kind=limit_hit account=${a.code} rupees=${rupees} limit=${a.dailyLimit}`);
      hits.push(a);
    }
    return hits;
  }

  // ---------- shared apply (job and API) ----------

  private async applyChanges(changes: QrChange[], clients: ClientRow[], now: number, warnings: string[]): Promise<{ done: QrChange[]; pushFailed: number; failedClients: string[] }> {
    const done: QrChange[] = [];
    let pushFailed = 0;
    const failedClients: string[] = [];
    for (const ch of changes) {
      await this.movesCol.updateMany({ clientId: ch.clientId, pushedAt: null, supersededAt: { $exists: false } }, { $set: { supersededAt: new Date(now) } });
      const row: QrMoveRow = { ...ch, at: new Date(now), pushedAt: null, attempts: 0, lastError: null };
      const ins = await this.movesCol.insertOne(row);
      const _id = ins.insertedId;
      let set = false;
      try {
        set = await this.clientService.setQrIdIf(ch.clientId, ch.from, ch.to);
      } catch (err) {
        warnings.push(`qrId write failed for ${ch.clientId}: ${String((err as Error)?.message ?? err).replace(/\S*@\S*/g, '<id>').slice(0, 120)}`);
      }
      if (!set) {
        await this.movesCol.updateOne({ _id }, { $set: { lastError: 'client_changed', supersededAt: new Date(now) } });
        warnings.push(`qrId of ${ch.clientId} changed meanwhile: move skipped`);
        continue;
      }
      done.push(ch);
      const repl = clients.find((c) => c.clientId === ch.clientId)?.repl ?? null;
      const push = await this.push(repl, ch.to);
      if (!push.ok) { pushFailed++; failedClients.push(ch.clientId); }
      await this.movesCol.updateOne({ _id }, { $set: { attempts: 1, pushedAt: push.ok ? new Date(now) : null, lastError: push.ok ? null : push.error } });
    }
    return { done, pushFailed, failedClients };
  }

  /** Pending pushes of the latest move per client whose qrId still is that move's target; others are superseded. */
  private async retryPushes(clients: ClientRow[], now: number): Promise<{ tried: number; ok: number; noticeFor: QrMoveRow[] }> {
    const pending = await this.movesCol.find({ pushedAt: null, supersededAt: { $exists: false } }, { sort: { at: 1 } }).toArray();
    let tried = 0, ok = 0;
    const noticeFor: QrMoveRow[] = [];
    for (const m of pending) {
      const client = clients.find((c) => c.clientId === m.clientId);
      if (!client || !sameId(client.qrId, m.to)) {
        await this.movesCol.updateOne({ _id: m._id }, { $set: { supersededAt: new Date(now) } });
        continue;
      }
      tried++;
      const push = await this.push(client.repl, m.to);
      const attempts = (m.attempts ?? 0) + 1;
      const $set: Record<string, unknown> = { attempts, pushedAt: push.ok ? new Date(now) : null, lastError: push.ok ? null : push.error };
      if (push.ok) ok++;
      else if (attempts >= PUSH_NOTICE_AFTER && !m.noticedAt) { $set.noticedAt = new Date(now); noticeFor.push({ ...m, attempts }); }
      await this.movesCol.updateOne({ _id: m._id }, { $set });
    }
    return { tried, ok, noticeFor };
  }

  /** GET <repl>/setactiveqr?upi=... (tg-aut regenerates QR.jpg). The id goes in params, so no URL log carries it. */
  private async push(repl: string | null, upi: string): Promise<{ ok: boolean; error: string | null }> {
    if (!repl) return { ok: false, error: 'no_repl' };
    try {
      const res = await fetchWithTimeout(`${repl.replace(/\/+$/, '')}/setactiveqr`, {
        method: 'GET', params: { upi }, timeout: SETACTIVEQR_TIMEOUT_MS, validateStatus: () => true,
        notificationConfig: { enabled: false },
      }, 0);
      const status = res?.status;
      const okStatus = typeof status === 'number' && status >= 200 && status < 300;
      if (okStatus && (res?.data as { success?: unknown } | undefined)?.success !== false) return { ok: true, error: null };
      return { ok: false, error: status ? `status ${status}` : 'no_response' };
    } catch {
      return { ok: false, error: 'request_failed' };
    }
  }

  private async sendNotice(accounts: UpiAccount[], moves: QrChange[], limitHits: UpiAccount[], failed: QrMoveRow[]): Promise<void> {
    if (!moves.length && !limitHits.length && !failed.length) return;
    const nameOf = (upiId: string) => accounts.find((a) => a.ids.some((i) => sameId(i.upiId, upiId)))?.name ?? '?';
    const groups = new Map<string, string[]>();
    for (const m of moves) {
      const k = `${nameOf(m.to)}, ${m.reason}`;
      groups.set(k, [...(groups.get(k) ?? []), `${m.clientId} ${m.from ? maskId(m.from) : 'none'} -> ${maskId(m.to)}`]);
    }
    const details = [
      ...limitHits.map((a) => `${a.name}: daily limit reached (${Math.round(a.dailyLimit! * LIMIT_SWITCH_SHARE)} of ${a.dailyLimit})`),
      ...[...groups].map(([k, v]) => `${k}: ${v.join('; ')}`),
      ...failed.map((m) => `QR push failing (${m.attempts}x) for ${m.clientId} -> ${maskId(m.to)}: ${m.lastError ?? 'error'}`),
    ];
    try {
      await sendBotNotice('notif', { title: 'UPI QR moves', details }, { timeout: 5000 });
    } catch (err) {
      this.logger.warn(`upi-accounts kind=notice_failed err=${String((err as Error)?.message ?? err).slice(0, 120)}`);
    }
  }

  // ---------- write pipeline ----------

  /**
   * One write: plan on fresh state (400/404/409 thrown there), desiredQr on the planned state, then, unless dryRun,
   * persist and apply the moves under the same lease as the job. dryRun reads only.
   */
  private async write(dryRun: boolean, now: number, plan: (ctx: Ctx) => Plan | Promise<Plan>): Promise<WriteResult> {
    const run = async (): Promise<WriteResult> => {
      const ctx: Ctx = { accounts: await this.loadAccounts(), clients: await this.loadClients() };
      const p = await plan(ctx);
      const d = desiredQr(p.accounts, this.toQr(ctx.clients), now);
      const warnings = [...p.warnings, ...d.warnings];
      if (dryRun) return { dryRun: true, changes: d.changes, warnings };
      if (p.register) await this.register(p.register.code, p.register.upiId, p.register.listed, now);
      for (const doc of p.inserts) {
        try {
          await this.accountsCol.insertOne({ ...doc });
        } catch (e) {
          if (isDuplicateKey(e)) throw new ConflictException(`Account ${doc.code} already exists.`);
          throw e;
        }
      }
      for (const s of p.saves) {
        const r = await this.accountsCol.replaceOne({ code: s.next.code, updatedAt: s.prevUpdatedAt }, { ...s.next });
        if (r.matchedCount !== 1) throw new ConflictException(`Someone else changed account ${s.next.code} at the same time. Reload and try again.`);
      }
      const applied = await this.applyChanges(d.changes, ctx.clients, now, warnings);
      if (applied.failedClients.length) {
        warnings.push(`QR not updated yet for ${applied.failedClients.join(', ')}: the client did not answer. It is retried every 5 minutes.`);
      }
      await this.sendNotice(p.accounts, applied.done, [], []);
      return { dryRun: false, changes: applied.done, warnings };
    };
    if (dryRun) return run();
    const token = await this.claimLease(now);
    if (!token) throw new ServiceUnavailableException('UPI accounts are busy (job running), retry in a minute');
    try {
      return await run();
    } finally {
      await this.releaseLease(token, now);
    }
  }

  private planReplace(accounts: UpiAccount[], prev: UpiAccount, next: UpiAccount): Plan {
    return { accounts: accounts.map((a) => (a.code === prev.code ? next : a)), saves: [{ next, prevUpdatedAt: prev.updatedAt }], inserts: [], warnings: [] };
  }

  /** Whether the id already is a value of the upi-ids doc (fresh Mongo read, not the per-process cache). */
  private async isListed(upiId: string): Promise<boolean> {
    const doc = (await this.col('upi-ids').findOne({})) ?? {};
    return Object.entries(doc).some(([k, v]) => k !== '_id' && typeof v === 'string' && sameId(v, upiId));
  }

  /**
   * Make a new id "ours" for every reader: a flat acc_<CODE>_<n> key in the upi-ids doc (only when the value is not
   * there yet; existing keys never touched) and an upi-labels row (only when the id has none).
   */
  private async register(code: string, upiId: string, listed: boolean, now: number): Promise<void> {
    if (!listed) {
      const doc = (await this.col('upi-ids').findOne({})) ?? {};
      const already = Object.entries(doc).some(([k, v]) => k !== '_id' && typeof v === 'string' && sameId(v, upiId));
      if (!already) {
        let n = 1;
        while (Object.prototype.hasOwnProperty.call(doc, `acc_${code}_${n}`)) n++;
        const key = `acc_${code}_${n}`;
        if (RESERVED_UPI_KEYS.has(key)) throw new BadRequestException('reserved upi-ids key');
        await this.upiIds.update({ [key]: upiId });
        this.logger.log(`upi-accounts kind=upi_key_added key=${key} id=${maskId(upiId)}`);
      }
    }
    const labels = this.col('upi-labels');
    const rows = await labels.find({}, { projection: { upiId: 1 } }).toArray();
    if (!rows.some((r) => sameId(r?.upiId, upiId))) {
      await labels.insertOne({ upiId, label: code, since: new Date(now) });
      this.logger.log(`upi-accounts kind=label_added label=${code} id=${maskId(upiId)}`);
    }
  }

  // ---------- validation ----------

  private findAccount(accounts: UpiAccount[], code: string): UpiAccount {
    const a = accounts.find((x) => x.code === str(code).toUpperCase());
    if (!a) throw new NotFoundException(`unknown account ${code}`);
    return a;
  }

  private name(v: unknown, required: boolean): string | undefined {
    const s = str(v);
    if (!s) { if (required) throw new BadRequestException('name is required'); return undefined; }
    if (s.length > 64) throw new BadRequestException('name is longer than 64 characters');
    return s;
  }

  private accountStatus(v: unknown): AccountStatus {
    if (!ACCOUNT_STATUSES.includes(v as AccountStatus)) throw new BadRequestException(`status must be one of ${ACCOUNT_STATUSES.join(', ')}`);
    return v as AccountStatus;
  }

  private idStatus(v: unknown): IdStatus {
    if (!ID_STATUSES.includes(v as IdStatus)) throw new BadRequestException(`status must be one of ${ID_STATUSES.join(', ')}`);
    return v as IdStatus;
  }

  /** undefined = not given; null = no limit; else a positive ₹ amount. */
  private dailyLimit(v: unknown): number | null | undefined {
    if (v === undefined) return undefined;
    if (v === null) return null;
    if (typeof v !== 'number' || !Number.isFinite(v) || v <= 0) throw new BadRequestException('dailyLimit must be a positive number or null');
    return v;
  }

  // ---------- lease ----------

  private get runs(): Col { return this.col('controlPlaneJobRuns'); }

  private async claimLease(now: number): Promise<string | null> {
    const claimToken = randomUUID();
    const set = { leaseOwner: this.owner, leaseExpiresAt: new Date(now + UPI_ACCOUNTS_LEASE_MS), startedAt: new Date(now), claimToken };
    const r = await this.runs.updateOne(
      { _id: UPI_ACCOUNTS_LEASE_ID, $or: [{ leaseExpiresAt: { $lt: new Date(now) } }, { leaseExpiresAt: { $exists: false } }] },
      { $set: set },
    );
    if (r.modifiedCount === 1) return claimToken;
    try {
      await this.runs.insertOne({ _id: UPI_ACCOUNTS_LEASE_ID, ...set });
      return claimToken;
    } catch (e) {
      if (isDuplicateKey(e)) return null;
      throw e;
    }
  }

  private async releaseLease(token: string, now: number): Promise<void> {
    await this.runs.updateOne(
      { _id: UPI_ACCOUNTS_LEASE_ID, claimToken: token },
      { $set: { leaseExpiresAt: new Date(0), lastRunAt: new Date(now) }, $unset: { leaseOwner: '' } },
    );
  }
}
