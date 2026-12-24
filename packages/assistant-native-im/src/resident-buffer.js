import { mkdirSync, openSync, closeSync, statSync, realpathSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

/** Only the short interval between a platform ACK and DSH intake. No
 * dispatch outcome, command, agent run or outbound receipt is stored here.
 * @typedef {{source:string,bot:string,revision:string}} Account */

/** Copy only selected protocol fields. The isolated QQ trial carries an
 * opaque local capability, never a raw QQ referrer, event or credential.
 * @param {any} frame @param {boolean} qq */
function encode(frame,qq) {
  /** @param {unknown} value */
  const string=value=>typeof value==='string' ? value : undefined;
  /** @param {unknown} value */
  const strings=value=>Array.isArray(value) ? value.filter(item=>typeof item==='string') : undefined;
  const {id,chat,sender,quote,referrer:ref,attachments}=frame;
  const route=ref?.groupRouting;
  return JSON.stringify({
    id,eventId:string(frame.eventId),text:string(frame.text),aliases:strings(frame.aliases),
    time:Number.isSafeInteger(frame.time) ? frame.time : undefined,
    mentionsSelf:typeof frame.mentionsSelf==='boolean' ? frame.mentionsSelf : undefined,
    chat:{id:chat.id,type:chat.type,name:string(chat.name),
      ...(chat.parent ? {parent:{id:chat.parent.id,type:chat.parent.type,name:string(chat.parent.name)}} : {}),
      ...(chat.rootMessageId ? {rootMessageId:chat.rootMessageId} : {})},
    sender:{id:sender.id,name:string(sender.name)},quote:quote?.id && {id:string(quote.id),text:string(quote.text)},
    referrer:qq ? {qqPassiveV1:string(ref?.qqPassiveV1)} : ref && {
      chat:string(ref.chat),message:string(ref.message),
      groupRouting:route && {messageId:string(route.messageId),mentions:strings(route.mentions)},
      transcribedAudio:Array.isArray(ref.transcribedAudio) ? ref.transcribedAudio.filter(Number.isSafeInteger) : undefined
    },
    attachments:attachments?.map((/** @type {any} */ item)=>({
      id:item.id,kind:item.kind,name:string(item.name),mime:string(item.mime)
    }))
  });
}

/** @param {{directory:string,accounts:Account[],retentionMs:number,maxFrames?:number,maxBytes?:number}} options */
export function openBuffer({directory,accounts,retentionMs,maxFrames=256,maxBytes=4*1024*1024}) {
  // im/src/config.ts:45, minimum rc.1 event deduplication horizon. Never
  // extend it, including when reopening with a larger local time budget.
  if (![retentionMs,maxFrames,maxBytes].every(n=>Number.isSafeInteger(n) && n>0) || retentionMs>3600000) {
    throw Error('Invalid native ingress limits');
  }
  const root=join(directory,'native-protocol');
  mkdirSync(root,{recursive:true,mode:0o700});
  if (statSync(root).mode & 0o077) throw Error('Native staging requires a private directory');
  const file=join(root,'frames.db');
  closeSync(openSync(file,'a',0o600));
  const identity=statSync(file,{bigint:true}), localFile=realpathSync(file);
  const db=new DatabaseSync(file);
  try {
    // One owner of the physical connections per instance. A second process
    // must fail here, before constructing any Bot API poller or WebSocket.
    db.exec(`PRAGMA journal_mode=DELETE; PRAGMA synchronous=FULL;
      PRAGMA locking_mode=EXCLUSIVE; PRAGMA secure_delete=ON;
      BEGIN EXCLUSIVE;
      CREATE TABLE IF NOT EXISTS frames (
        seq INTEGER PRIMARY KEY, bot TEXT NOT NULL, source TEXT NOT NULL, revision TEXT NOT NULL,
        event TEXT NOT NULL, payload TEXT, created INTEGER NOT NULL, expires INTEGER NOT NULL,
        ephemeral INTEGER NOT NULL, state TEXT NOT NULL, UNIQUE(bot,event)
      );
      COMMIT;`);
    for (const row of db.prepare('SELECT DISTINCT bot,source,revision FROM frames').all()) {
      if (!accounts.some(a=>a.bot===row.bot && a.source===row.source && a.revision===row.revision)) {
        throw Error('Native staged frames belong to another connector revision');
      }
    }
    // A lost worker acknowledgement and a previous process's in-memory
    // WeCom attachment or QQ passive handle cannot be recovered on restart.
    db.exec("UPDATE frames SET state='uncertain' WHERE state='forwarding' OR ephemeral=1");
  } catch (error) { db.close(); throw error; }
  const expire=db.prepare(`UPDATE frames SET state='uncertain', payload=NULL
    WHERE payload IS NOT NULL AND (created>? OR expires<=? OR created<=?)`);
  function sweep() {
    const now=Date.now();
    expire.run(now,now,now-retentionMs);
  }
  const counts=db.prepare(`SELECT count(*) AS total,
    count(*) FILTER(WHERE state='uncertain') AS uncertain FROM frames`);
  const current=db.prepare('SELECT 1 FROM frames WHERE bot=? AND event=?');
  const budget=db.prepare('SELECT count(*) AS n,coalesce(sum(length(CAST(payload AS BLOB))),0) AS size FROM frames WHERE bot=?');
  const insert=db.prepare(`INSERT INTO frames(bot,source,revision,event,payload,created,expires,ephemeral,state)
    VALUES(?,?,?,?,?,?,?,?,'queued')`);
  const claim=db.prepare(`UPDATE frames SET state='forwarding'
    WHERE seq=(SELECT seq FROM frames WHERE bot=? AND state='queued' ORDER BY seq LIMIT 1)
    RETURNING seq,payload`);
  const clear=db.prepare("DELETE FROM frames WHERE seq=? AND state='forwarding'");
  const hold=db.prepare("UPDATE frames SET state='uncertain' WHERE seq=?");
  return {
    // Keep filenames out of transport snapshots and the control pipe.
    // Do not reopen or close another fd on the locked SQLite file.
    /** @param {string} home */
    belongsTo(home) {
      const current=join(home,'native-protocol','frames.db');
      if (current!==localFile || realpathSync(current)!==current) return false;
      const local=statSync(current,{bigint:true});
      return local.isFile() && local.dev===identity.dev && local.ino===identity.ino;
    },
    /** @param {Account} account @param {any} frame */
    append({source,bot,revision},frame) {
      const event=frame.eventId ?? frame.id;
      if (![event,frame.id,frame.chat?.id,frame.sender?.id].every(value=>typeof value==='string' && value) ||
          !['group','direct','thread'].includes(frame.chat.type) || frame.unstableId ||
          (frame.chat.type==='thread' && (!frame.chat.parent || !['direct','group','topic'].includes(frame.chat.parent.type) ||
            typeof frame.chat.rootMessageId!=='string' || !frame.chat.rootMessageId)) ||
          (!frame.text?.trim() && !frame.attachments?.length) ||
          frame.attachments?.some((/** @type {any} */ item)=>typeof item.id!=='string' || !item.id ||
            !['img','audio','video','file'].includes(item.kind))) {
        throw Error('Cannot stage an unidentifiable native message');
      }
      if (current.get(bot,event)) return;
      // Only already-normalized protocol fields; never carry the transport,
      // application secret, raw callback or downloaded bytes into staging.
      const qq=bot.startsWith('qq:');
      const payload=encode(frame,qq);
      const used=budget.get(bot);
      if (!used || Number(used.n)>=maxFrames || Number(used.size)+Buffer.byteLength(payload)>maxBytes) {
        throw Error('Native staging is full');
      }
      const now=Date.now();
      insert.run(bot,source,revision,event,payload,now,now+retentionMs,qq || (bot.startsWith('wecom:') && frame.attachments?.length) ? 1 : 0);
    },
    /** @param {string} bot */
    take(bot) {
      const row=claim.get(bot);
      if (row) return {seq:Number(row.seq),frame:JSON.parse(String(row.payload))};
    },
    /** @param {number} seq @param {boolean} confirmed */
    settle(seq,confirmed) {
      if (confirmed && clear.run(seq).changes===1) return;
      hold.run(seq);
    },
    counts() {
      sweep();
      const row=counts.get();
      return {pending:Number(row?.total)-Number(row?.uncertain),uncertain:Number(row?.uncertain)};
    },
    close() { db.close(); }
  };
}
