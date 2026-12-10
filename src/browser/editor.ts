import type * as monaco from 'monaco-editor';

import { SessionBridge } from '../bridge/index.ts';
import type { Cursor, EditorHost, GrantedRead, LineEnding, Report, TextChange } from '../bridge/index.ts';
import {
  DEFAULT_SAVE_SETTLE_MS,
  followEndedByFileGone,
  followEndedByLeaving,
  followEndedByTyping,
  goToCursorNotFound,
  goToNotInFile,
  grantUnion,
  peerColour,
  realTimers,
  render,
  translucent,
} from '../bridge/index.ts';
import type { GrantRefusal, Timers } from '../bridge/index.ts';
import type { FolderWork } from './folder.ts';
import { grantLevels } from './tree.ts';
import type { GrantChild } from './tree.ts';
import type { Role } from '../engine/index.ts';
import type { RoomEngine } from './relay.ts';
import { roomGoneMessage } from './ended.ts';
import { languageForPath } from './languages.ts';
import { badgeCss, initials, onePerLine } from './presence.ts';

/**
 * A room-supplied string as literal markdown text.
 *
 * A decoration's `hoverMessage` is markdown, and every peer name in it comes
 * from the room: a host named `![](http://…/l.png)` — 32 characters, so the
 * protocol's own display-name bound admits it — would otherwise make each
 * guest's browser fetch that URL the moment they hovered its caret. Every
 * ASCII punctuation character CommonMark may read as structure is escaped
 * here, so a name paints as the text it is and can build no link, image or
 * code span, while a name of letters (the common case) is untouched.
 */
export function literalMarkdown(text: string): string {
  return text.replace(/[!"#$%&'()*+,\-./:;<=>?@[\\\]^_`{|}~]/g, '\\$&');
}

/** What the binding reports to the page, in the page's own vocabulary. */
export type BindingNotice =
  | { kind: 'documents'; documents: string[] }
  | { kind: 'peers'; count: number; names: string[] }
  | { kind: 'roster'; participants: Participant[] }
  | { kind: 'grant'; paths: string[] }
  /**
   * The follow as it stands. `ended` is the reason a follow the person did *not* stop has just
   * gone; the page says it on its transient line, since the state it described has left the screen
   * and nothing else says why.
   */
  | { kind: 'follow'; following: Following | undefined; ended?: string }
  /** The editor put `path` in front by itself: a go-to landing, or a file following its move. */
  | { kind: 'landed'; path: string }
  | { kind: 'roomGone'; reason: string }
  /** The host's socket detached and the grace window is running, in milliseconds. */
  | { kind: 'grace'; graceMs: number }
  /** The host came back inside the grace; the name is the room's, and may be blank. */
  | { kind: 'hostBack'; name: string }
  | { kind: 'disconnected' }
  /**
   * The socket dropped mid-session and the engine's bounded retry is re-dialling it (`§9.1`). Its
   * own notice rather than a `status` line, because it is the one transient that stands until the
   * room answers: a retry runs for as long as the room's advertised grace, and a page that said
   * nothing through it would look healthy while nothing typed could reach the room.
   */
  | { kind: 'reconnecting' }
  | { kind: 'status'; text: string; topic: StatusTopic; peerId?: string }
  /**
   * Something the person asked for did not happen, and the sentence says why: a write the
   * stale-file guard refused, or a path this host could not read out of its own folder. The path the
   * failure is about is carried for the record and for a caller that wants to name it; the page
   * shows the sentence, on its transient line.
   */
  | { kind: 'failure'; text: string; path?: string }
  /** A write to `path` landed, which is the answer to a refusal that came before it. */
  | { kind: 'saved'; path: string };

/**
 * What a status sentence is about. The binding raises all of them; the page decides which ones it
 * shows, because a sentence whose fact is already on screen — under a control, in a menu, or
 * as the card that came back — is a second reading of the same thing rather than news.
 *
 * - `role`: this connection is a `viewer` (`§13.9`), so its documents take no edit. The editor is
 *   read-only and nothing else on the page says why.
 * - `refusal`: a go-to the room could not answer. The click had no other answer, and the sentence
 *   is carried with the peer it is about (`peerId`) so the page can stand it where that press was
 *   made.
 * - `follow`: a follow landing and the end of a follow. The followed face's ring and eye show
 *   who, the tree and the buffer show where, and the faces show who left.
 * - `error`: what the room said about the session itself. Nothing else carries it.
 * - `terminal`: the room is over. The card comes back with the room's own sentence.
 */
export type StatusTopic = 'role' | 'refusal' | 'follow' | 'error' | 'terminal';

/** Another participant, as the bar draws one face. */
export interface Participant {
  peerId: string;
  displayName: string;
  role: Role;
  /** The peer's colour: the same mapping the caret wears, so rows and carets agree. */
  colour: string;
  /** The room path the peer is in, when it has one open. */
  path: string | undefined;
}

/** Who this window follows, for the indicator. */
export interface Following {
  peerId: string;
  name: string;
  colour: string;
}

/**
 * What a go-to attempt came to, which is what `landOn` decides.
 *
 * - `landed`: the caret is on the peer's position.
 * - `waiting`: the room has not answered yet — the peer is here but their document, or their
 *   caret, has not arrived — so the next presence frame resolves it again.
 * - `refused`: the room answered and there is nowhere to land. The sentence went out as a
 *   `refusal` notice; the caller decides where it stands.
 * - `gone`: the peer is not in the room. A follow ends on it; a go-to never returns it, because
 *   a go-to for a peer who is not here refuses instead.
 */
export type GoToOutcome = 'landed' | 'waiting' | 'refused' | 'gone';

/**
 * How long a caret event waits before its position reaches the room. Monaco reports a
 * selection change for every keystroke of its own, and each one would otherwise cost a
 * read of the whole buffer and a presence frame; a burst — typing, a held arrow key, a
 * drag — becomes one of each instead. The desktop adapters coalesce on this same
 * interval, so a peer sees a caret move after the same delay whichever client sent it.
 */
export const SELECTION_INTERVAL_MS = 100;

export interface BindingOptions {
  /**
   * The room this binding drives. `RoomEngine` is what it asks of the engine, and `relay.ts` is
   * where the page's own socket and crypto are wired into it.
   */
  engine: RoomEngine;
  editor: monaco.editor.IStandaloneCodeEditor;
  onNotice: (notice: BindingNotice) => void;
  /**
   * Builds the buffer for a room path. Injected so this module never imports the
   * Monaco runtime — only its types — and the session logic stays importable
   * without a DOM. The page passes `monaco.editor.createModel`.
   */
  createModel: (text: string, language: string) => monaco.editor.ITextModel;
  /**
   * The folder this window was handed, when it was: the page's host half. A guest has none, so
   * its `save` stays a no-op and its reads stay refusals.
   */
  folder?: FolderWork;
  /** The clock the binding's own timers run on, and the bridge's; real timers unless a test drives its own. */
  timers?: Timers;
}

/**
 * A Monaco editor as the session bridge's host: remote text in, local edits out.
 *
 * Only this module knows about Monaco. Offsets are UTF-16 code units on both sides
 * (what `Y.Text` indices and Monaco's `getOffsetAt`/`getPositionAt` both count), so
 * no conversion sits between the room and the buffer.
 */
export class MonacoBinding implements EditorHost {
  readonly bridge: SessionBridge;

  private readonly engine: RoomEngine;
  private readonly editor: monaco.editor.IStandaloneCodeEditor;
  private readonly onNotice: (notice: BindingNotice) => void;
  private readonly createModel: BindingOptions['createModel'];
  private readonly folder: FolderWork | undefined;
  private readonly models = new Map<string, monaco.editor.ITextModel>();
  private readonly stops: Array<() => void> = [];
  private readonly colours = new Map<string, string>();
  private readonly badges = new Map<string, string>();
  /** The colour the page has given each seat, empty until it hands its room in (`setSeatColours`). */
  private seatColours: ReadonlyMap<string, string> = new Map();
  private readonly cursors: monaco.editor.IEditorDecorationsCollection;
  private readonly style: HTMLStyleElement;
  /** The badge rules alone, so a cache restart can drop the rules it no longer names. */
  private readonly badgeStyle: HTMLStyleElement;
  private readonly stopEngine: () => void;
  private readonly timers: Timers;
  /**
   * The editor as the bridge sees it, which differs from this binding in one call: `save`.
   *
   * A bridge save is a document the *room* changed, written on the bridge's own settle. The binding
   * records that debt (`remoteSaves`) and a strict settle consumes it, but the bridge's already-armed
   * timer is not cancelled with it. Routing the bridge's `save` here lets that deadline be answered
   * without I/O once the debt is gone — an already-settled callback is harmless — while the binding's
   * own calls to `save` and every other host call are this binding's.
   */
  private readonly bridgeHost: EditorHost;
  private applying = 0;
  /**
   * The armed writes of the documents this window hosts, one entry per path.
   *
   * A page-hosted room's document is not the file: the editor holds the buffer and the folder
   * holds the file. So a change this window makes itself is published to the room and has
   * nowhere else to reach the person's own working copy from — the page has no save gesture.
   * The bridge writes a document the *room* changed; this is the same write for the changes
   * this window makes, on the bridge's own settle so a burst of typing costs one write.
   *
   * One timer per path, as the bridge's own `saves` map is: a single slot for the whole binding let
   * a keystroke in one file cancel the write another was owed, and nothing re-armed it until that
   * file was edited again.
   */
  private readonly writeTimers = new Map<string, () => void>();
  /**
   * The write of a path that is in the folder now, with the pass a caller arriving mid-write is owed.
   *
   * Two writes of one path must not overlap: `write` in the folder captures the file's stamp before
   * its first `await`, so the second of two writes that started in the same settle is refused as
   * `stale` and the person is shown "something else wrote it" about a write that landed. A peer's
   * edit and this window's own keystroke arm a write each, which is the ordinary case when two people
   * type together, so both writers come through `save` and this is where they are ordered.
   */
  private readonly writes = new Map<string, PendingWrite>();
  /**
   * Paths whose room changes or failed writes still owe a save.
   *
   * The bridge writes a document the room changed on its own settle, in its own map, which this
   * binding's `writeTimers` never sees. Recording the path here lets the binding's disposal drain
   * that save instead of dropping it with the bridge, and lets a move wait on it through `settle`.
   */
  private readonly remoteSaves = new Set<string>();
  /** A caret move whose position is waiting for the interval to pass. */
  private selectionDirty = false;
  private selectionTimer: (() => void) | undefined;
  /** The carets the last frame drew, for a tap (`peerAt`). */
  private drawn: Cursor[] = [];
  private path: string | undefined;
  private disposed = false;
  private openingCycle = 0;
  /** Paths handed to the bridge, whose hold and seed run once per showing. */
  private readonly fronted = new Set<string>();
  /** The peer this window follows, by id: a local view state, never advertised. */
  private followingPeerId: string | undefined;
  private followingName = '';
  /** The path the follow last landed on, which is what tells a document the follow's file went. */
  private followingPath: string | undefined;
  /** A go-to whose document has not arrived yet: re-resolved on every room event. */
  private pendingGoTo: string | undefined;
  /** The room's listing and the tree derived from it, held until the set they come from moves. */
  private listing: string[] | undefined;
  private levels: Map<string, GrantChild[]> | undefined;
  /**
   * Paths this window took out of the room. A seat still holding one keeps it among the room's
   * documents, and only the grant may bring it back into the listing.
   */
  private readonly dropped = new Set<string>();
  /** The grant as last read, so a path the host took out of it is noticed here (`followGrant`). */
  private granted: Set<string>;
  /**
   * The room's open-document set as a set, held until a room event moves the set it came from.
   * The engine hands back a fresh sorted array per `documents()` call, so asking once per listed
   * path (the tree's mark key) re-derives and re-sorts the whole set per path.
   */
  private roomDocuments: Set<string> | undefined;
  /** The room-gone reason once the session has ended terminally, if it has. */
  private terminalReason: string | undefined;
  /** Whether this window has already been told it is a viewer (`§13.4`). */
  private viewerSaid = false;
  /** The read-only state the editor was last given, so a state that changes nothing is not sent. */
  private appliedReadOnly: boolean | undefined;
  /** Every landing stamps the cycle: a newer frame supersedes an older one still opening. */
  private landingCycle = 0;
  constructor(options: BindingOptions) {
    this.engine = options.engine;
    this.granted = new Set(this.engine.grantedPaths());
    this.editor = options.editor;
    this.onNotice = options.onNotice;
    this.createModel = options.createModel;
    this.folder = options.folder;
    this.timers = options.timers ?? realTimers;
    this.cursors = this.editor.createDecorationsCollection([]);
    this.style = document.createElement('style');
    document.head.appendChild(this.style);
    this.badgeStyle = document.createElement('style');
    document.head.appendChild(this.badgeStyle);
    this.bridgeHost = {
      text: (path) => this.text(path),
      lineEnding: (path) => this.lineEnding(path),
      applyChange: (path, change) => this.applyChange(path, change),
      save: (path) => this.saveOnDeadline(path),
      readGrantedFile: (path) => this.readGrantedFile(path),
      renderCursors: (cursors) => this.renderCursors(cursors),
      report: (report) => this.report(report),
    };
    this.bridge = new SessionBridge({ engine: this.engine, host: this.bridgeHost, timers: this.timers });
    // The selection events this binding's own remote apply raises are that apply's echo, and
    // nothing else can fire while it runs — no input is processed inside a synchronous
    // `pushEditOperations` — so they are not what the room is told. An interval a local move
    // already armed still flushes the position the caret holds when it runs.
    const selection = this.editor.onDidChangeCursorSelection(() => {
      if (this.applying === 0) {
        this.scheduleSelection();
      }
    });
    this.stops.push(() => selection.dispose());
    // The follow and the pending go-to re-resolve on every room event: a caret move
    // and a document arrival both land, and membership changes refresh the faces.
    this.stopEngine = this.engine.on((event) => {
      // The role is re-read on every event: a room state can change this connection's own role
      // without moving the faces or the listing, and neither of those is where this window's
      // role is read from. `applyEditability` skips a state that changes nothing.
      this.roomRole();
      switch (event.type) {
        case 'presenceChanged':
          this.refreshRoster();
          this.backgroundTick();
          break;
        case 'peersChanged':
          this.refreshRoster();
          this.backgroundTick();
          break;
        case 'documentChanged':
          this.backgroundTick();
          this.renderCursors(this.bridge.cursors());
          break;
        case 'documentsChanged':
          // The listing is the grant unioned with the open documents, so a
          // changed set re-renders the tree even when the grant itself is quiet.
          this.forgetListing();
          this.onNotice({ kind: 'grant', paths: this.grantListing() });
          this.backgroundTick();
          break;
        case 'grantChanged':
          this.followGrant();
          this.forgetListing();
          this.onNotice({ kind: 'grant', paths: this.grantListing() });
          break;
        default:
          break;
      }
    });
    this.applyEditability();
  }

  /**
   * A frame-driven re-landing: the socket may have dropped — the in-flight open
   * then rejects — and the next frame retries regardless, so failures stay here
   * rather than escaping as unhandled rejections. Explicit `follow`/`goTo` calls
   * still report to their caller.
   */
  private backgroundTick(): void {
    void this.followTick().catch(() => undefined);
    if (this.pendingGoTo !== undefined && this.followingPeerId === undefined) {
      void this.retryGoTo().catch(() => undefined);
    }
  }

  /** The room path currently in front of the editor, if any. */
  currentPath(): string | undefined {
    return this.path;
  }

  /** Whether the room is over: the faces are empty, the editor read-only. */
  isTerminal(): boolean {
    return this.terminalReason !== undefined;
  }

  /**
   * Puts a room path in front of the editor: asks the room for it on first
   * open, builds the model from the replica, and hands it to the bridge.
   * Re-showing a path already held and fronted touches no wire: a landing that
   * re-opened on every frame would answer its own open with the room event
   * that supersedes it, and follow could never land. Returns false if superseded or retired;
   * explicit navigation also ends any pending participant landing.
   */
  async openDocument(path: string): Promise<boolean> {
    if (this.disposed) { return false; }
    this.pendingGoTo = undefined;
    if (this.followingPeerId !== undefined) { this.clearFollow(); }
    return this.showDocument(path);
  }

  /**
   * Puts a path in front for a move this window made itself, leaving the person's own intent alone.
   *
   * The host's move knows the source and the destination, so this reopen is neither a guess nor a
   * deliberate navigation: a pending go-to or a follow is the person asking to be somewhere, not to
   * leave, so neither is cleared here. A tree click or a file open is deliberate and still clears both
   * through `openDocument`.
   */
  async reopenMoved(path: string): Promise<boolean> {
    if (this.disposed) {
      return false;
    }
    return this.showDocument(path);
  }

  private async showDocument(path: string): Promise<boolean> {
    if (this.disposed) {
      return false;
    }
    if (this.terminalReason !== undefined) {
      this.onNotice({ kind: 'status', topic: 'terminal', text: roomGoneMessage(this.terminalReason) });
      return false;
    }
    const cycle = (this.openingCycle += 1);
    const current = (): boolean =>
      !this.disposed && this.terminalReason === undefined && cycle === this.openingCycle;
    if (this.fronted.has(path) && this.models.get(path)?.isDisposed() === false) {
      this.path = path;
      this.editor.setModel(this.models.get(path) ?? null);
      this.applyEditability();
      this.scheduleSelection();
      this.renderCursors(this.bridge.cursors());
      return true;
    }
    if (!this.engine.openDocuments().includes(path)) {
      try {
        await this.engine.open(path);
      } catch (error: unknown) {
        if (!current()) { return false; }
        throw error;
      }
    }
    if (!current()) {
      return false;
    }
    let model = this.models.get(path);
    if (model === undefined || model.isDisposed()) {
      let text: string;
      try {
        text = await this.initialText(path, current);
      } catch (error: unknown) {
        if (!current()) { return false; }
        throw error;
      }
      if (!current()) {
        return false;
      }
      model = this.createModel(text, languageForPath(path));
      this.models.set(path, model);
      const changed = model.onDidChangeContent(() => {
        if (this.applying === 0 && this.path === path) {
          // Past the end nothing reaches the room: a keystroke that slipped
          // through the read-only guard echoes the state instead of landing
          // silently in the local model.
          if (this.terminalReason !== undefined) {
            this.onNotice({ kind: 'status', topic: 'terminal', text: roomGoneMessage(this.terminalReason) });
            return;
          }
          // A local edit ends the follow: the caret has moved to the peer's
          // position, so typing on would have the next frame yank it back. A
          // remote apply runs with `applying` raised and never lands here.
          this.localEditEndsFollow();
          this.bridge.documentChanged(path);
          this.scheduleWrite(path);
        }
      });
      this.stops.push(() => changed.dispose());
    }
    this.path = path;
    this.editor.setModel(model);
    this.applyEditability();
    this.bridge.documentOpened(path);
    this.fronted.add(path);
    this.scheduleSelection();
    this.renderCursors(this.bridge.cursors());
    return true;
  }

  closeDocument(path: string): void {
    this.bridge.documentClosed(path);
    this.remoteSaves.delete(path);
    this.fronted.delete(path);
    if (this.path === path) {
      this.path = undefined;
      this.editor.setModel(null);
      this.applyEditability();
    }
    this.models.get(path)?.dispose();
    this.models.delete(path);
  }

  /**
   * Ends every document among `paths`, and falls back to nothing in front of the editor.
   *
   * This is what a deletion does to the room. The files are gone from the folder and from the grant
   * the host republished, so a document of one is a path the room no longer has: the hold is
   * released (which is what takes the path out of the room's open set once no peer holds it), the
   * buffer is dropped, and a window showing it goes back to the pane with no document in it rather
   * than to a buffer nothing will ever write whole again.
   *
   * A follow whose subject was in one of the files ends here, because the file it was following has
   * gone: the follow lands where a peer is, and there is nowhere to land.
   */
  dropDocuments(paths: readonly string[]): void {
    const gone = new Set(paths);
    if (gone.size === 0) {
      return;
    }
    for (const path of gone) {
      this.dropped.add(path);
    }
    this.forgetListing();
    const followed = this.followingPath !== undefined && gone.has(this.followingPath);
    const name = this.followingName;
    if (followed) {
      this.clearFollow();
    }
    for (const path of [...this.fronted]) {
      if (gone.has(path)) {
        this.closeDocument(path);
      }
    }
    if (followed) {
      this.onNotice({ kind: 'follow', following: undefined, ended: followEndedByFileGone(name) });
    }
  }

  /**
   * Ends the documents the host took out of the grant, in every window and not only the host's.
   *
   * A guest in a file the host moved or deleted would otherwise keep it listed and keep typing into
   * a document no folder holds. The delta names what arrived and what went and nothing else: it does
   * not name a destination, so this does not guess one. A host's own move knows its source-to-
   * destination mapping and reopens the name it knows (`main.ts`, `moveEntry`); a guest's old
   * document ends, and the next explicit open or the owner's move is what brings the new name back.
   */
  private followGrant(): void {
    const before = this.granted;
    const after = new Set(this.engine.grantedPaths());
    this.granted = after;
    const gone = [...before].filter((path) => !after.has(path));
    if (gone.length === 0) {
      return;
    }
    this.dropDocuments(gone);
  }

  dispose(): void {
    if (this.disposed) {
      return;
    }
    this.disposed = true;
    this.stopEngine();
    this.cancelSelection();
    // Flushed rather than dropped: the folder handle and the buffers are both still valid here (the
    // models are disposed below), and a keystroke inside the settle is the person's own text. A
    // notice from the write is not said — the page's chrome is being taken down with the binding.
    this.flushWrites();
    this.drawn = [];
    this.followingPeerId = undefined;
    this.pendingGoTo = undefined;
    for (const stop of this.stops.splice(0)) {
      stop();
    }
    this.bridge.dispose();
    for (const model of this.models.values()) {
      model.dispose();
    }
    this.models.clear();
    this.style.remove();
    this.badgeStyle.remove();
  }

  // -- the faces, the grant tree, the follow --------------------------------

  /**
   * The room's other participants, read at the moment it is asked for. A peer with
   * no document is still listed: it has a colour whether or not the page has handed
   * its seats in — the bridge's own derivation from the peer id — so there is always
   * a caret colour to look it up by.
   */
  participants(): Participant[] {
    // Past the end nobody is here: the faces clear instead of lingering
    // with live-looking actions.
    if (this.terminalReason !== undefined) {
      return [];
    }
    const paths = new Map<string, string>();
    for (const presence of this.engine.presence()) {
      const peer = presence.peer;
      const path = presence.state?.path;
      if (peer !== undefined && path !== undefined) {
        paths.set(peer.peer_id, path);
      }
    }
    return this.engine.peers().map((peer) => ({
      peerId: peer.peer_id,
      displayName: peer.display_name === '' ? peer.peer_id : peer.display_name,
      role: peer.role,
      colour: this.seatColour(peer.peer_id, peerColour(peer.peer_id)),
      path: paths.get(peer.peer_id),
    }));
  }

  /**
   * The colour each seat wears in this window, keyed by peer id, as the page worked it out from the
   * room its own bar draws (`seats.ts`). Handed in rather than derived here, so the faces, the
   * tree's badges and the carets are one answer instead of three that can disagree.
   *
   * A peer the map does not name keeps the bridge's colour — the hash of its id — which is also what
   * a page that hands no seats in at all reads, owner and guest alike.
   */
  setSeatColours(colours: ReadonlyMap<string, string>): void {
    if (this.disposed || sameColours(this.seatColours, colours)) {
      return;
    }
    this.seatColours = colours;
    // The carets and their badges are already drawn in the colours this replaces: a seat moves
    // under them whenever somebody joins or leaves, and the frame that says so repaints here.
    this.renderCursors(this.bridge.cursors());
  }

  /** The seat's colour where the page named one, and what the binding would have drawn otherwise. */
  private seatColour(peerId: string, otherwise: string): string {
    return this.seatColours.get(peerId) ?? otherwise;
  }

  /**
   * What the room offers: its grant, unioned with the documents it holds open, so
   * a server older than `doc.grant` still offers everything the room knows.
   *
   * Held until the set it comes from moves, which is a room event: the listing is read
   * once per render rather than once per directory the tree recurses into, and a tree
   * that is thousands of paths long is the difference between a scan and thousands of
   * them.
   */
  grantListing(): string[] {
    if (this.listing === undefined) {
      const held = this.engine.documents().filter((path) => !this.dropped.has(path));
      this.listing = grantUnion(this.engine.grantedPaths(), held);
    }
    return this.listing;
  }

  /** The paths are read from the engine again after the next room event. */
  private forgetListing(): void {
    this.listing = undefined;
    this.levels = undefined;
    this.roomDocuments = undefined;
  }

  /**
   * Whether a room path holds no published text: listed (or followed into)
   * but never sent by anyone, so its buffer starts empty. Empty is not the
   * same as unpublished — a file that arrived and was emptied reads `has` —
   * and the hold taken by the open brings the sync before it resolves, so
   * this is settled by the time the opener asks. `has` is the engine's
   * receipt and only that: reading a path's text does not fabricate a
   * document, so a window that has merely looked still reads unpublished.
   */
  isUnpublished(path: string): boolean {
    return !this.engine.has(path);
  }

  /**
   * Whether the room holds this path open, which is what puts a file's text in the room.
   *
   * The room's own document set, not this window's holds (`openDocuments`): the tree's `●` answers
   * *has this file's text left its folder?*, which is a fact about the room and not about the person
   * looking at it. Both roles receive the same report, so the dot means the same thing on both.
   */
  isOpenInRoom(path: string): boolean {
    this.roomDocuments ??= new Set(this.engine.documents());
    return this.roomDocuments.has(path);
  }

  /** Whether this window holds the path's text, from the room's replica. */
  hasText(path: string): boolean {
    return this.engine.has(path);
  }

  /**
   * Whether the text this window can show for the path is empty.
   *
   * The buffer in front of the editor is what a person sees, so it answers first — a host that has
   * read a file off its own disk holds text the room has not received yet — and the replica behind
   * it answers otherwise.
   */
  isTextEmpty(path: string): boolean {
    const model = this.models.get(path);
    if (model !== undefined && !model.isDisposed()) {
      return model.getValue() === '';
    }
    return this.engine.has(path) && this.engine.text(path) === '';
  }

  /** The immediate children of `directory` in the listing, for one tree level. */
  grantTree(directory = ''): GrantChild[] {
    this.levels ??= grantLevels(this.grantListing());
    return this.levels.get(directory) ?? [];
  }

  /** Who this window follows, for the indicator. */
  following(): Following | undefined {
    if (this.followingPeerId === undefined) {
      return undefined;
    }
    return {
      peerId: this.followingPeerId,
      name: this.followingName,
      colour: this.seatColour(this.followingPeerId, peerColour(this.followingPeerId)),
    };
  }

  /**
   * Go to a participant: land once where they are. A pending landing is a
   * one-shot follow: the hold taken by the open is what makes the room send the
   * text, so a document that has not arrived yet resolves again on every event.
   * A deliberate navigation stops following first, the same class as typing.
   *
   * The outcome is what the attempt came to, which is the caller's to answer for:
   * the room's refusal is a notice, and whether the press landed is what tells the
   * page whether the act is over.
   */
  async goTo(peerId: string): Promise<GoToOutcome> {
    if (this.terminalReason !== undefined) {
      throw new Error(roomGoneMessage(this.terminalReason));
    }
    if (this.followingPeerId !== undefined) {
      this.clearFollow();
    }
    this.pendingGoTo = peerId;
    // The pending peer was just set, so the attempt is made rather than skipped.
    return (await this.retryGoTo()) ?? 'waiting';
  }

  private async retryGoTo(): Promise<GoToOutcome | undefined> {
    const peerId = this.pendingGoTo;
    if (peerId === undefined) {
      return undefined;
    }
    const cycle = (this.landingCycle += 1);
    const valid = (): boolean => cycle === this.landingCycle && this.pendingGoTo === peerId;
    const outcome = await this.landOn(peerId, 'go', valid);
    if (outcome !== 'waiting' && valid()) {
      this.pendingGoTo = undefined;
    }
    return outcome;
  }

  /**
   * Follow a participant: land where they are, and again on every frame. The
   * indicator goes up before the first landing — the target is known and a frame
   * is incoming, so immediate feedback beats silence. The result says whether this request
   * still owns the landing when it settles, for the page's deferred focus and panel changes.
   */
  async follow(peerId: string): Promise<boolean> {
    if (this.terminalReason !== undefined) {
      throw new Error(roomGoneMessage(this.terminalReason));
    }
    if (this.followingPeerId !== peerId) {
      this.followingPeerId = peerId;
      this.followingName = this.displayLabel(peerId);
      this.pendingGoTo = undefined;
      this.onNotice({ kind: 'follow', following: this.following() });
    }
    const landing = this.followTick();
    const opening = this.openingCycle;
    await landing;
    return !this.disposed && this.followingPeerId === peerId && this.openingCycle === opening;
  }

  /** Stop following. The indicator going down is the whole announcement. */
  stopFollowing(): void {
    this.clearFollow();
  }

  /**
   * One landing on a peer's presence: open, resolve, place the caret and reveal
   * it. Never lands at offset zero for an anchor that does not resolve: without
   * the text that is a frame still to come, and with the text it is a refusal.
   */
  private async landOn(
    peerId: string,
    mode: 'go' | 'follow',
    valid: () => boolean,
  ): Promise<GoToOutcome> {
    const record = this.engine.presence().find((candidate) => candidate.peer?.peer_id === peerId);
    if (record === undefined) {
      if (this.engine.peers().some((peer) => peer.peer_id === peerId)) {
        return 'waiting';
      }
      if (mode === 'go') {
        this.onNotice({
          kind: 'status',
          topic: 'refusal',
          peerId,
          text: goToNotInFile(this.displayLabel(peerId)),
        });
        return 'refused';
      }
      return 'gone';
    }
    if (record.peer !== undefined && mode === 'follow') {
      this.followingName = peerName(record.peer.display_name, peerId);
    }
    const path = record.state?.path;
    if (path === undefined) {
      return 'waiting';
    }
    const landed = await this.showDocument(path);
    // A newer frame or navigation supersedes this landing, even if it returns to the same path.
    if (!landed || this.disposed || this.path !== path || !valid()) {
      return 'waiting';
    }
    if (mode === 'follow') {
      // What the follow is showing, so a deletion of that file can end it (`dropDocuments`).
      this.followingPath = path;
    }
    const selection = record.state?.selection;
    // A path without a selection is a caret still unknown, as in an empty document, which
    // publishes no anchors. A follow waits for the next frame to bring it, and a go-to has
    // already arrived: the file is open.
    if (selection === undefined) {
      if (mode === 'go') {
        this.onNotice({ kind: 'landed', path });
        return 'landed';
      }
      return 'waiting';
    }
    const resolved = this.engine.resolveSelection(path, selection);
    if (resolved === undefined) {
      if (!this.engine.has(path)) {
        return 'waiting';
      }
      if (mode === 'go') {
        this.onNotice({
          kind: 'status',
          topic: 'refusal',
          peerId,
          text: goToCursorNotFound(this.displayLabel(peerId)),
        });
      }
      return 'refused';
    }
    const model = this.models.get(path);
    const position = model?.getPositionAt(resolved.head);
    if (position !== undefined) {
      this.editor.setPosition({ lineNumber: position.lineNumber, column: position.column });
      this.editor.revealPositionInCenter({ lineNumber: position.lineNumber, column: position.column });
    }
    this.scheduleSelection();
    // A follow re-landing says who and where: the followed face's ring and the file strip carry
    // both, so a sentence here would be the same fact in a second place.
    this.onNotice(mode === 'follow' ? { kind: 'follow', following: this.following() } : { kind: 'landed', path });
    return 'landed';
  }

  /** The follow's every frame: re-read presence and land again. */
  private async followTick(): Promise<void> {
    const peerId = this.followingPeerId;
    if (peerId === undefined) {
      return;
    }
    const cycle = (this.landingCycle += 1);
    const valid = (): boolean => cycle === this.landingCycle && this.followingPeerId === peerId;
    const outcome = await this.landOn(peerId, 'follow', valid);
    if (outcome === 'gone' && valid()) {
      const name = this.followingName;
      this.clearFollow();
      this.onNotice({ kind: 'follow', following: undefined, ended: followEndedByLeaving(name) });
    }
  }

  private localEditEndsFollow(): void {
    if (this.followingPeerId === undefined) {
      return;
    }
    const name = this.followingName;
    this.clearFollow();
    this.onNotice({ kind: 'follow', following: undefined, ended: followEndedByTyping(name) });
  }

  private clearFollow(): void {
    this.followingPeerId = undefined;
    this.followingPath = undefined;
    this.onNotice({ kind: 'follow', following: undefined });
  }

  private refreshRoster(): void {
    this.onNotice({ kind: 'roster', participants: this.participants() });
  }

  /**
   * Enters the terminal state: the follow and any pending landing end, the
   * editor goes read-only so keystrokes never land silently, and the page
   * learns the room is over as its own notice — ahead of the `disconnected`
   * that follows, so the resting state keeps the reason.
   */
  private enterTerminal(reason: string): void {
    if (this.terminalReason !== undefined) {
      return;
    }
    this.terminalReason = reason;
    this.pendingGoTo = undefined;
    this.landingCycle += 1;
    if (this.followingPeerId !== undefined) {
      this.clearFollow();
    }
    this.applyEditability();
    this.onNotice({ kind: 'roomGone', reason });
  }

  /**
   * The role the room's state gives this connection (`§13.4`), read on every event.
   *
   * A room seats a connection as `viewer` and never as anything else: `§13.9` has a
   * viewer keep its own edit and publish none of it, so a buffer that accepted a keystroke would
   * show text the room never receives, and the sentence is said once rather than on every state
   * that arrives. It is read here rather than at the events that name a roster or a listing,
   * because this connection's own role is in neither: a state can relabel it and move nothing
   * else.
   */
  private roomRole(): void {
    this.applyEditability();
    if (this.engine.session().role === 'viewer' && !this.viewerSaid) {
      this.viewerSaid = true;
      this.onNotice({
        kind: 'status',
        topic: 'role',
        text: 'You are a viewer in this room, so its files are read-only.',
      });
    }
  }

  /**
   * The editor accepts text only while a room document is in front of it: an
   * editor with no document bound to the room is a buffer in no document at all,
   * and anything typed there is a ghost — nothing publishes it and no peer sees
   * it, while it looks like a file. A room that shares no document therefore
   * opens nothing and stays read-only until a document arrives (`openDocument`);
   * closing the last one locks it again and the room being over locks it for
   * good. A `selvage/2` room's `viewer` is the room's own word on top of that:
   * nothing it types is published either (§13.9). No sentence is coined for the
   * document case: Monaco answers the attempt itself (`Cannot edit in read-only
   * editor`) and the grant tree already reads `The host has not shared any files
   * yet.` when the room offers nothing.
   */
  private applyEditability(): void {
    const readOnly =
      this.terminalReason !== undefined ||
      this.path === undefined ||
      this.engine.session().role === 'viewer';
    if (readOnly === this.appliedReadOnly) {
      return;
    }
    this.appliedReadOnly = readOnly;
    const options = this.editor as unknown as { updateOptions?: (next: { readOnly: boolean }) => void };
    options.updateOptions?.({ readOnly });
  }

  /**
   * The text a document starts with.
   *
   * The room's own text when the room has any for the path — a path the room already holds is
   * the room's, and this window does not put its disk copy over an edit a peer made
   * (`seed`'s rule in the bridge, read here rather than after the fact), rendered into the ending the
   * file itself wears: the replica is LF whatever the file is, so a model built from the replica
   * alone would put every line back as LF on the host's first keystroke. When the room holds
   * nothing and this window is the host, the file is read out of the folder *now*, because the
   * open is the host's own click and the disk is the source of truth: `engine.text` is empty
   * for a path nobody has published, and a model built from it would leave the host looking at
   * an empty buffer for a file it can plainly see. The text then reaches the replica through
   * the bridge's ordinary `documentOpened` seed. A refusal is said out loud and the buffer
   * starts empty, which is what a listing the host cannot serve looks like.
   */
  private async initialText(path: string, current: () => boolean): Promise<string> {
    if (this.folder === undefined || this.bridge.role() !== 'host') {
      return this.engine.text(path);
    }
    if (this.engine.has(path)) {
      // The room already holds the path, and the replica is LF whatever the file is (`toCrdt`). A
      // file a guest opened first is the one this reaches: building the model from the replica will
      // not do, because the host's first keystroke would then put every line back as LF. The
      // ending is the one the read of this path recorded, which is the file's own.
      return render(this.engine.text(path), this.folder.layout(path)?.eol ?? '\n');
    }
    const read = await this.folder.read(path);
    if (read.kind === 'text') {
      return read.text;
    }
    // A newer navigation won while this read was in the folder, so its refusal is not this
    // window's to say: the document it was opening is no longer the one in front.
    if (current()) {
      this.say({ kind: 'failure', text: hostReadSentence(read.cause, path) });
    }
    return this.engine.text(path);
  }

  /**
   * Asks the room for a path's text without putting it in front of the editor.
   *
   * This is the engine's own `open`, the same call opening a file makes, and it is the only way a
   * room sends text: there is no read-only fetch in the protocol, and a second mechanism would be a
   * second thing to keep true (`§6.3`, `§12`). What it does not do is build a model or change what
   * the editor shows, so a download of a file the person is not looking at leaves the buffer where
   * it was.
   */
  async requestText(path: string): Promise<void> {
    if (this.terminalReason !== undefined) {
      throw new Error(roomGoneMessage(this.terminalReason));
    }
    await this.engine.open(path);
  }

  /** The name a sentence says: the room's, or the id when the room left it blank. */
  private displayLabel(peerId: string): string {
    const peer = this.engine.peers().find((candidate) => candidate.peer_id === peerId);
    const display =
      peer?.display_name ??
      this.engine.presence().find((record) => record.peer?.peer_id === peerId)?.peer?.display_name ??
      '';
    return peerName(display, peerId);
  }

  // -- EditorHost ----------------------------------------------------------

  text(path: string): string | undefined {
    return this.models.get(path)?.getValue();
  }

  lineEnding(path: string): LineEnding {
    return this.models.get(path)?.getEOL() === '\r\n' ? '\r\n' : '\n';
  }

  async applyChange(path: string, change: TextChange): Promise<boolean> {
    const model = this.models.get(path);
    if (model === undefined || model.isDisposed()) {
      return false;
    }
    // A room change lands here, and the bridge arms its own write for it; a host remembers the path
    // so a disposal or a move does not outrun that write (`remoteSaves`).
    if (this.folder !== undefined) {
      this.remoteSaves.add(path);
    }
    const range = toRange(model, change.start, change.end);
    this.applying += 1;
    try {
      model.pushEditOperations(
        [],
        [{ range, text: change.text, forceMoveMarkers: true }],
        () => null,
      );
    } finally {
      this.applying -= 1;
    }
    return true;
  }

  /**
   * The write a bridge deadline asks for, answered without I/O when the debt that armed it is gone.
   *
   * The bridge arms this for a document the room changed, and records no debt of its own that a
   * strict settle consumes; the binding's `remoteSaves` is that record. Once `settle` has written
   * the document, an already-armed deadline is asking for a write that already happened, so it is
   * answered `true` — no old source is touched and no refusal is reported for a save that did not
   * fail. A deadline that still owes work — a fresher room change, a local edit, an active write,
   * or a failure that restored its debt — takes the ordinary path.
   */
  private async saveOnDeadline(path: string): Promise<boolean> {
    if (!this.hasPendingWrites([path])) {
      return true;
    }
    return this.save(path);
  }

  async save(path: string): Promise<boolean> {
    this.remoteSaves.delete(path);
    const model = this.models.get(path);
    if (this.folder === undefined || model === undefined || model.isDisposed()) {
      // A guest's save is a no-op: its document is virtual and there is no file to write. So is
      // a host's for a path it does not hold — nothing here knows the text to write.
      return true;
    }
    const running = this.writes.get(path);
    if (running !== undefined) {
      // A write of this path is in the folder. Waiting for it and asking for one more pass if the
      // buffer moved is what keeps two writers of one file from overlapping; `writes` says why.
      running.text = model.getValue();
      running.again = true;
      const refused = await running.done;
      if (refused !== undefined) {
        throw refused;
      }
      return true;
    }
    let settle: (error: Error | undefined) => void = () => undefined;
    const done = new Promise<Error | undefined>((resolve) => {
      settle = resolve;
    });
    const slot: PendingWrite = { done, settle, again: false, text: model.getValue() };
    this.writes.set(path, slot);
    let error: Error | undefined;
    try {
      let pass = await this.writeOnce(this.folder, path, slot.text);
      while (slot.again && pass.error === undefined) {
        slot.again = false;
        const current = this.models.get(path);
        const text = current !== undefined && !current.isDisposed() ? current.getValue() : slot.text;
        if (text === pass.text) {
          // The buffer holds what the folder was just given: the second caller was the same settle
          // asking twice, which is the ordinary shape of a peer's edit and a local keystroke together.
          break;
        }
        pass = await this.writeOnce(this.folder, path, text);
      }
      error = pass.error;
    } catch (failure: unknown) {
      error = failure instanceof Error ? failure : new Error(String(failure));
    } finally {
      this.writes.delete(path);
      if (error !== undefined) {
        this.remoteSaves.add(path);
      }
      slot.settle(error);
    }
    if (error !== undefined) {
      throw error;
    }
    return true;
  }

  /**
   * One write of a path's settled text, with the outcome rather than an exception.
   *
   * The caller retains a pending snapshot so disposal can drain a newer edit after destroying the
   * model. A refusal is returned rather than thrown so `save` can pass it to every waiting caller.
   */
  private async writeOnce(
    folder: FolderWork,
    path: string,
    text: string,
  ): Promise<{ error?: Error; text: string }> {
    const outcome = await folder.write(path, text);
    if (outcome.kind === 'refused') {
      return { error: new Error(outcome.sentence), text };
    }
    this.say({ kind: 'saved', path });
    return { text };
  }

  /**
   * Says something to the page, unless the binding is gone.
   *
   * The only notices a disposed binding can still raise are the ones from the flush `dispose` runs,
   * and they would land on chrome that is being taken down with it.
   */
  private say(notice: BindingNotice): void {
    if (!this.disposed) {
      this.onNotice(notice);
    }
  }

  /**
   * Reads a file out of the folder this window was handed, for a path the room asked for.
   *
   * The path came from a peer and is not trusted, so the folder's own read applies the shared
   * grant rule before it resolves anything, and this window's answer is the text or the reason
   * there is none. A window with no folder shares nothing and says so in the cause that carries
   * no sentence: the guest role never serves a path.
   */
  async readGrantedFile(path: string): Promise<GrantedRead> {
    if (this.folder === undefined) {
      return { kind: 'refused', cause: 'not-granted' };
    }
    return this.folder.read(path);
  }

  /**
   * The peer whose caret sits at `offset` in the showing document, or whose
   * selection covers it — the peer the guest has just put a finger on.
   *
   * A pointer device reads a peer's `label · role` from the caret decoration's
   * hover; a finger has no hover and a native tooltip never paints on touch, so
   * the page taps that decoration and says the same line (`main.ts`). The exact
   * position is tried first, because a tap lands on a character, and a peer's
   * selection second, so a tap inside their fill names them too.
   *
   * The path is read here rather than trusted from the frame: opening a document
   * changes `path` and the model in one step, and the room's next frame — the one
   * that re-draws the carets — arrives later. An offset into the new buffer must
   * never be answered with the previous document's carets.
   */
  peerAt(offset: number): Cursor | undefined {
    if (this.disposed) {
      return undefined;
    }
    const here = this.drawn.filter((cursor) => cursor.path === this.path);
    const exact = here.find((cursor) => cursor.head === offset);
    if (exact !== undefined) {
      return exact;
    }
    return here.find(
      (cursor) =>
        cursor.anchor !== cursor.head &&
        offset >= Math.min(cursor.anchor, cursor.head) &&
        offset <= Math.max(cursor.anchor, cursor.head),
    );
  }

  renderCursors(cursors: Cursor[]): void {
    // The bridge's colours are the desktop client's, derived from the peer id. This window's seats
    // are its own, so a cursor is repainted on the way to the screen — caret, fill and badge together.
    const seated = cursors.map((cursor) => this.seatCursor(cursor));
    const model = this.path === undefined ? undefined : this.models.get(this.path);
    if (model === undefined) {
      this.cursors.clear();
      this.drawn = [];
      return;
    }
    const here = seated.filter((cursor) => cursor.path === this.path);
    this.drawn = seated;
    // One glyph-margin badge per line: badges on one line share a lane and
    // would draw over one another, so the lowest peer id wins the lane.
    const badged = onePerLine(here, (cursor) => model.getPositionAt(cursor.head).lineNumber);
    this.cursors.set(
      here.flatMap((cursor) => {
        const caretRange = toRange(model, cursor.head, cursor.head);
        const line = model.getPositionAt(cursor.head).lineNumber;
        const caretOptions: monaco.editor.IModelDecorationOptions = {
          className: this.colourClass(`caret:${cursor.colour}`, `border-left: 2px solid ${cursor.colour};`),
          hoverMessage: { value: `${literalMarkdown(cursor.label)} · ${literalMarkdown(cursor.role)}` },
          overviewRuler: {
            color: cursor.colour,
            position: 4 as monaco.editor.OverviewRulerLane,
          },
          stickiness: CURSOR_STICKINESS,
        };
        if (badged.get(line)?.peerId === cursor.peerId) {
          caretOptions.glyphMarginClassName = this.badgeClass(cursor);
        }
        const caret = { range: caretRange, options: caretOptions };
        // A peer draws as a caret bar, a selection fill and nothing else — the
        // pair the desktop client draws. A whole-line marker under the peer's
        // line reads as the document's own rule and says nothing the bar does
        // not, so there is none.
        if (cursor.anchor === cursor.head) {
          return [caret];
        }
        return [
          caret,
          {
            range: toRange(model, cursor.anchor, cursor.head),
            options: {
              inlineClassName: this.colourClass(
                `fill:${cursor.fill}`,
                `background-color: ${cursor.fill};`,
              ),
              stickiness: CURSOR_STICKINESS,
            },
          },
        ];
      }),
    );
  }

  report(report: Report): void {
    if (this.disposed) {
      return;
    }
    switch (report.kind) {
      case 'documents':
        this.onNotice({ kind: 'documents', documents: report.documents });
        break;
      case 'grant':
        this.onNotice({ kind: 'grant', paths: this.grantListing() });
        break;
      case 'peers':
        this.onNotice({
          kind: 'peers',
          count: report.peers.length,
          names: report.peers.map((peer) => peer.display_name),
        });
        break;
      case 'hostDetached':
        // The window, not a sentence: the page is where the sentence and the number counting
        // in it live, and a duration on this side would have to be re-derived from prose.
        this.onNotice({ kind: 'grace', graceMs: report.graceMs });
        break;
      case 'hostAttached':
        this.onNotice({ kind: 'hostBack', name: report.peer.display_name });
        break;
      case 'roomGone':
        this.onNotice({ kind: 'status', topic: 'terminal', text: `room closed: ${report.reason}` });
        this.enterTerminal(report.reason);
        break;
      case 'sessionError':
        // The code stays for a bug report, except the generic one a local fault carries, which
        // would only repeat the sentence's own word.
        this.onNotice({
          kind: 'status',
          topic: 'error',
          text: `The session reported an error: ${report.message}${report.code === 'error' ? '' : ` (${report.code})`}`,
        });
        break;
      case 'saveFailed':
        this.onNotice({
          kind: 'failure',
          text: report.message ?? `The room\u2019s text could not be written to ${report.path}.`,
          path: report.path,
        });
        break;
      case 'reconnecting':
        this.onNotice({ kind: 'reconnecting' });
        break;
      case 'disconnected':
        this.onNotice({ kind: 'status', topic: 'terminal', text: 'disconnected' });
        this.onNotice({ kind: 'disconnected' });
        break;
      default:
        break;
    }
  }

  // -- local selection out ---------------------------------------------------

  /**
   * Arms the one flush the interval allows. The flush reads the selection when it runs,
   * so what a burst publishes is where the caret ended — and a document that closed in
   * the meantime publishes nothing — rather than every step of the way there.
   */
  private scheduleSelection(): void {
    this.selectionDirty = true;
    if (this.selectionTimer !== undefined) {
      return;
    }
    this.selectionTimer = this.timers.after(SELECTION_INTERVAL_MS, () => {
      this.selectionTimer = undefined;
      this.flushSelection();
    });
  }

  /** Drops the armed flush, so a disposed binding leaves no timer behind. */
  private cancelSelection(): void {
    if (this.selectionTimer !== undefined) {
      this.selectionTimer();
      this.selectionTimer = undefined;
    }
    this.selectionDirty = false;
  }

  /**
   * Arms the write of a document this window hosts, on the bridge's own settle.
   *
   * A window with no folder shares nothing: a guest's document is virtual and its `save` is a
   * no-op, so there is nothing to write and no timer to arm. The same settle the bridge uses for a
   * document the room changed, so a burst of typing costs one write. Re-arming touches only this
   * path's own timer: another file's write is not this edit's to cancel.
   */
  private scheduleWrite(path: string): void {
    if (this.folder === undefined) {
      return;
    }
    this.cancelWrite(path);
    this.writeTimers.set(
      path,
      this.timers.after(DEFAULT_SAVE_SETTLE_MS, () => {
        this.writeTimers.delete(path);
        void this.writeSettled(path);
      }),
    );
  }

  /** Drops one path's armed write, so the next edit of it re-arms the settle from now. */
  private cancelWrite(path: string): void {
    const cancel = this.writeTimers.get(path);
    if (cancel !== undefined) {
      cancel();
      this.writeTimers.delete(path);
    }
  }

  hasPendingWrites(paths: readonly string[]): boolean {
    return paths.some((path) => this.writeTimers.has(path) || this.writes.has(path) || this.remoteSaves.has(path));
  }

  /** Drains edits arriving during the writes too; a failure rejects rather than authorizing a move. */
  async settle(path: string): Promise<void> {
    while (this.writeTimers.has(path) || this.writes.has(path) || this.remoteSaves.has(path)) {
      this.cancelWrite(path);
      await this.save(path);
    }
  }

  /** Writes every armed document now, in place of the settle nobody is left to wait for. */
  private flushWrites(): void {
    for (const path of new Set([
      ...this.writeTimers.keys(),
      ...this.writes.keys(),
      ...this.remoteSaves,
    ])) {
      this.writeTimers.get(path)?.();
      void this.writeSettled(path);
    }
    this.writeTimers.clear();
  }

  /**
   * Writes the settled document, and reports a refusal the way a failed save is reported.
   *
   * `save` throws the folder's own sentence rather than answering `false`, so a refused write —
   * the stale-file guard's, chiefly — reaches the person through the same notice the bridge
   * emits for a write it made itself.
   */
  private async writeSettled(path: string): Promise<void> {
    try {
      await this.save(path);
    } catch (error: unknown) {
      // A refusal from the flush `dispose` runs is not said: the page's chrome is being taken down
      // with the binding and there is no row left to mark. An automatic settle's refusal is said here,
      // which is the whole of what this guard does.
      if (!this.disposed) {
        this.report({
          kind: 'saveFailed',
          path,
          message: error instanceof Error ? error.message : undefined,
        });
      }
    }
  }

  private flushSelection(): void {
    if (!this.selectionDirty) {
      return;
    }
    this.selectionDirty = false;
    this.publishSelection();
  }

  private publishSelection(): void {
    if (this.disposed || this.applying > 0) {
      return;
    }
    const path = this.path;
    const model = path === undefined ? undefined : this.models.get(path);
    const selection = this.editor.getSelection();
    if (path === undefined || model === undefined || selection === null) {
      return;
    }
    this.bridge.selectionChanged(path, {
      anchor: model.getOffsetAt({
        lineNumber: selection.selectionStartLineNumber,
        column: selection.selectionStartColumn,
      }),
      head: model.getOffsetAt({
        lineNumber: selection.positionLineNumber,
        column: selection.positionColumn,
      }),
    });
  }

  /**
   * One cursor in this window's own seat colour, fill and all. The bridge derives a peer's colour
   * from its id — the desktop client's rule, so the same peer reads the same in every window of
   * it — and the page's seats replace it wherever one is named.
   */
  private seatCursor(cursor: Cursor): Cursor {
    const seat = this.seatColours.get(cursor.peerId);
    if (seat === undefined) {
      return cursor;
    }
    // The same quarter alpha the bridge fills a selection with.
    return { ...cursor, colour: seat, fill: translucent(seat, 0.25) };
  }

  private colourClass(name: string, rule: string): string {
    const known = this.colours.get(name);
    if (known !== undefined) {
      return known;
    }
    const className = `selvage-${this.colours.size}`;
    this.colours.set(name, className);
    this.style.append(`.${className} { ${rule} }\n`);
    return className;
  }

  /**
   * The glyph-margin badge class for one peer, cached per (initials, colour)
   * so a cursor move never mints a rule. Bounded: a rename loop churns keys,
   * so past the bound the cache restarts — the next frame repaints it — and
   * its rules go with it, so the sheet stays as bounded as the cache.
   */
  private badgeClass(cursor: Pick<Cursor, 'label' | 'colour'>): string {
    const text = initials(cursor.label);
    const key = `${text}\0${cursor.colour}`;
    const known = this.badges.get(key);
    if (known !== undefined) {
      return known;
    }
    if (this.badges.size >= MAX_BADGE_CLASSES) {
      this.badges.clear();
      this.badgeStyle.textContent = '';
    }
    const className = `selvage-badge-${this.badges.size}`;
    this.badges.set(key, className);
    this.badgeStyle.append(`${badgeCss(className, text, cursor.colour)}\n`);
    return className;
  }
}

function peerName(displayName: string, peerId: string): string {
  return displayName === '' ? peerId : displayName;
}

/**
 * Whether two seat maps name the same colour for the same peer, so a presence frame that moved
 * nobody costs no repaint: the page hands its seats in on every frame the room reports.
 */
function sameColours(left: ReadonlyMap<string, string>, right: ReadonlyMap<string, string>): boolean {
  if (left.size !== right.size) {
    return false;
  }
  for (const [peerId, colour] of left) {
    if (right.get(peerId) !== colour) {
      return false;
    }
  }
  return true;
}

/**
 * The write of one path that is in the folder now, and the pass a caller arriving mid-write is owed.
 *
 * `done` resolves with the refusal the passes hit, or `undefined`, once every pass this slot owes has
 * run: a caller that arrived while one was in flight waits on it rather than starting a second write
 * beside it. `again` is that caller's ask for one more pass, which runs only if the buffer has moved
 * by then — two requests inside one settle are one write.
 */
interface PendingWrite {
  readonly done: Promise<Error | undefined>;
  readonly settle: (error: Error | undefined) => void;
  again: boolean;
  text: string;
}

/**
 * What a refusal to read a path for the host's *own* open says, in the page's words.
 *
 * The bridge has its own sentences for a refusal it reports after a *peer* asked for a path
 * (`refusalSentence`), and they are deliberately anonymous for a name the grant excludes. This
 * one is for the person who clicked a row in their own tree, so it names the file and says what
 * they can do; the cause that carries no sentence to a peer is said here, because the host is
 * not guessing at its own folder.
 */
function hostReadSentence(cause: GrantRefusal, path: string): string {
  switch (cause) {
    case 'not-granted':
      return `${path} is not a path this room shares, so it cannot be opened.`;
    case 'missing':
      return `${path} is not in the folder any more, so there is nothing to open.`;
    case 'not-a-file':
      return `${path} is not a plain file in the folder, so there is nothing to open.`;
    case 'too-large':
      return `${path} is too large for a room to carry, so it cannot be shared or opened here.`;
    case 'binary':
      return `${path} is not a text file, and a room carries only text, so it cannot be opened here.`;
  }
}

/** How many badge classes a rename loop may mint before the cache restarts. */
const MAX_BADGE_CLASSES = 64;

/**
 * The stickiness a peer's caret bar and selection fill are tracked with.
 *
 * Monaco's default (`AlwaysGrowsWhenTypingAtEdges`, `0`) widens a decoration whose
 * edge the local person types at, and three Enters pressed at a peer's own position
 * stretch their zero-width caret over lines 11–14: a bar across all four and its
 * glyph-margin badge repeated on each. The desktop client draws both decorations
 * with `DecorationRangeBehavior.ClosedClosed`, the value Monaco names
 * `NeverGrowsWhenTypingAtEdges` (`1`), so a peer's caret stays the point it is
 * between frames. Named numerically because this module imports Monaco's types only.
 */
export const CURSOR_STICKINESS = 1;

function toRange(model: monaco.editor.ITextModel, from: number, to: number): monaco.IRange {
  const start = model.getPositionAt(Math.min(from, to));
  const end = model.getPositionAt(Math.max(from, to));
  return {
    startLineNumber: start.lineNumber,
    startColumn: start.column,
    endLineNumber: end.lineNumber,
    endColumn: end.column,
  };
}
