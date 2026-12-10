import { isAbsolute } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

const bootstrapReservations = new WeakMap();

export class OwnerStoreLockError extends Error {
  constructor() {
    super('Owner store lock is unavailable');
    this.name = 'OwnerStoreLockError';
    this.code = 'ERR_OWNER_STORE_LOCK';
  }
}

// サーバー内部の OS 境界だけが接続と固定のサイドカーパスを渡す。
// この API の引数をブラウザーの要求から受け取らない。
// 呼び出し元は両方が別々の安定したローカル実ファイルであること、
// サイドカーが全インスタンスで同じ固定ファイルを指すこと、
// SQLite の通常のファイルロックが有効なことを保証する。
// パスの一致はファイルの同一性、置換防止、アクセス権を証明しない。
// サイドカーのロックは同時実行の制御にだけ使う。本人確認は呼び出し元が行う。
//
// サイドカーは未使用の専用接続とする。成功後は返された所有インスタンスだけが
// その接続を使い、close() で閉じる。失敗時は呼び出し元が接続を管理する。
// 資格情報の接続は常に呼び出し元が管理する。
export function acquireOwnerStoreLock(credentialDb, sidecarDb, expectedSidecarPath) {
  let began = false;
  try {
    if (!(credentialDb instanceof DatabaseSync) || !(sidecarDb instanceof DatabaseSync) ||
        credentialDb === sidecarDb || !credentialDb.isOpen || !sidecarDb.isOpen ||
        sidecarDb.isTransaction !== false ||
        typeof expectedSidecarPath !== 'string' || !isAbsolute(expectedSidecarPath)) return null;

    const credentialPath = credentialDb.location('main');
    const sidecarPath = sidecarDb.location('main');
    if (!credentialPath || credentialPath === sidecarPath || sidecarPath !== expectedSidecarPath) {
      return null;
    }

    sidecarDb.exec('BEGIN');
    began = true;
    // main だけに書き込みを要求し、読み取り専用接続での取得を拒否する。
    // この変更はコミットせず、接続を閉じるとロールバックされる。
    sidecarDb.exec('PRAGMA main.user_version = 0');
    if (sidecarDb.isTransaction !== true) return null;
  } catch {
    try {
      if (began && sidecarDb.isTransaction) sidecarDb.exec('ROLLBACK');
    } catch {
      // 呼び出し元は失敗した接続を閉じてから再試行する。
      throw new OwnerStoreLockError();
    }
    return null;
  }

  let held = true;
  const lock = Object.freeze({
    // 資格情報を使う同期操作の直前に呼び出す。
    requireDatabase() {
      try {
        if (held && credentialDb.isOpen && sidecarDb.isOpen && sidecarDb.isTransaction) {
          return credentialDb;
        }
      } catch {
        // SQLite 由来の詳細を呼び出し元に返さない。
      }
      held = false;
      throw new OwnerStoreLockError();
    },

    close() {
      held = false;
      try {
        if (sidecarDb.isOpen) sidecarDb.close();
      } catch {
        throw new OwnerStoreLockError();
      }
    },
  });
  bootstrapReservations.set(lock, false);
  return lock;
}

export function reserveOwnerBootstrapClaimStore(lock) {
  if (bootstrapReservations.get(lock) !== false) return false;
  lock.requireDatabase();
  // 同じ取得に対する予約は保持し、再取得時は新しいハンドルで登録する。
  bootstrapReservations.set(lock, true);
  return true;
}
