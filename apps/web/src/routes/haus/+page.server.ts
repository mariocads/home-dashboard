import { getDb } from '#lib/server/db.ts';
import { loadHouse } from '#lib/server/loxone.ts';
import type { PageServerLoad } from './$types';

export const load: PageServerLoad = async () => {
  const { db } = await getDb();
  return { view: await loadHouse(db) };
};
