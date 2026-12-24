import { DailyError } from '../src/domain/errors.js';
import { writeSourceLock } from '../src/sources/lock.js';

try {
  const appended = process.argv[2] === undefined ? writeSourceLock() : writeSourceLock(process.argv[2]);
  console.log(JSON.stringify({ appended }));
} catch (error) {
  if (error instanceof DailyError) {
    console.error(JSON.stringify({ status: 'refused', code: error.code, message: error.message }));
    process.exitCode = 4;
  } else {
    throw error;
  }
}
