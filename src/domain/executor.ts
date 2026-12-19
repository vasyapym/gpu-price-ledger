import type { Transaction } from 'kysely';
import type { Database, Db } from '../db.js';

export type Tx = Transaction<Database>;
export type Executor = Db | Tx;
