/** How many files the overview suggests. Enough to get a footing in an
 *  unfamiliar repository, few enough to actually open. */
const STARTING_FILES = 6;

const FILE_PREFIX = "file:";

/** The files out of a learning path, in its order.
 *
 *  A learning path opens with entry points, which are functions and routes,
 *  and on many repositories the first ones found belong to the examples
 *  folder. The overview answers a plainer question — which files does the
 *  rest of this project lean on? — so it keeps the files and drops the rest. */
export function startingFiles(evidenceIds: string[]): string[] {
  return evidenceIds
    .filter((id) => id.startsWith(FILE_PREFIX))
    .map((id) => id.slice(FILE_PREFIX.length))
    .slice(0, STARTING_FILES);
}
