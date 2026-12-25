const normalize = (s) =>
  String(s || "")
    .toLowerCase()
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/\s+/g, " ")
    .trim();

const escapeRegExp = (str) => String(str).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** Simple Levenshtein distance for typo-tolerant ranking */
export const levenshtein = (a, b) => {
  const s1 = String(a || "");
  const s2 = String(b || "");
  const m = s1.length;
  const n = s2.length;
  if (!m) return n;
  if (!n) return m;
  const dp = Array.from({ length: m + 1 }, () => new Array(n + 1).fill(0));
  for (let i = 0; i <= m; i++) dp[i][0] = i;
  for (let j = 0; j <= n; j++) dp[0][j] = j;
  for (let i = 1; i <= m; i++) {
    for (let j = 1; j <= n; j++) {
      const cost = s1[i - 1] === s2[j - 1] ? 0 : 1;
      dp[i][j] = Math.min(dp[i - 1][j] + 1, dp[i][j - 1] + 1, dp[i - 1][j - 1] + cost);
    }
  }
  return dp[m][n];
};

/**
 * Damerau-Levenshtein (optimal string alignment) distance.
 * Treats adjacent character transpositions (e.g. "pnat" -> "pant", "wacth" -> "watch") as cost 1.
 */
export const damerauLevenshtein = (a, b) => {
  const s1 = String(a || "");
  const s2 = String(b || "");
  const m = s1.length;
  const n = s2.length;
  if (!m) return n;
  if (!n) return m;

  const dp = Array.from({ length: m + 1 }, () => new Array(n + 1).fill(0));
  for (let i = 0; i <= m; i++) dp[i][0] = i;
  for (let j = 0; j <= n; j++) dp[0][j] = j;

  for (let i = 1; i <= m; i++) {
    for (let j = 1; j <= n; j++) {
      const cost = s1[i - 1] === s2[j - 1] ? 0 : 1;
      let val = Math.min(
        dp[i - 1][j] + 1, // deletion
        dp[i][j - 1] + 1, // insertion
        dp[i - 1][j - 1] + cost, // substitution
      );
      if (i > 1 && j > 1 && s1[i - 1] === s2[j - 2] && s1[i - 2] === s2[j - 1]) {
        val = Math.min(val, dp[i - 2][j - 2] + 1); // transposition
      }
      dp[i][j] = val;
    }
  }
  return dp[m][n];
};

/**
 * Rank suggestions against query with precision-first ordering:
 *   0: exact match
 *   1: starts with query
 *   2: whole-word prefix match (\bq)
 *   3: whole-word / whole-phrase match (\bq\b)
 *  10+: tight Damerau-Levenshtein match (only for query len >= 4)
 * Mid-word substring matches (e.g. "pant" in "elephant") are rejected.
 */
export const rankSuggestions = (query, items, { limit = 8, getLabel = (x) => x } = {}) => {
  const q = normalize(query);
  if (!q) return [];

  const qEsc = escapeRegExp(q);
  const wordPrefixRegex = new RegExp(`(?:^|[\\s,./\\\\|+\\-_])${qEsc}`, "i");
  const wholeWordRegex = new RegExp(`(?:^|[\\s,./\\\\|+\\-_])${qEsc}(?:$|[\\s,./\\\\|+\\-_])`, "i");
  const allowFuzzy = q.length >= 4;
  const maxDist = q.length >= 6 ? 2 : 1;
  const isSingleWordQuery = !q.includes(" ");

  const scored = (items || [])
    .map((item) => {
      const rawLabel = getLabel(item);
      const label = normalize(rawLabel);
      if (!label) return null;

      let score = 999;

      if (label === q) {
        score = 0;
      } else if (label.startsWith(q)) {
        score = 1;
      } else if (wholeWordRegex.test(label)) {
        score = 3;
      } else if (wordPrefixRegex.test(label)) {
        score = 2;
      } else if (allowFuzzy) {
        let bestDist = Infinity;

        // Compare full label if similar length
        if (Math.abs(label.length - q.length) <= maxDist + 1) {
          const dist = damerauLevenshtein(q, label);
          if (dist <= maxDist) bestDist = Math.min(bestDist, dist);
        }

        // For single-word queries, compare against individual words in the label
        if (isSingleWordQuery) {
          const words = label.split(/[\s,./\\|+\-_]+/).filter((w) => w.length >= 3);
          for (const word of words) {
            if (Math.abs(word.length - q.length) > maxDist + 1) continue;
            // Require same starting letter for distance-1 on short words (len 4) to avoid noise
            if (q.length === 4 && word[0] !== q[0]) {
              const trans = damerauLevenshtein(q, word);
              if (trans === 1 && q[0] === word[1] && q[1] === word[0]) {
                bestDist = Math.min(bestDist, 1);
              }
              continue;
            }
            const dist = damerauLevenshtein(q, word);
            if (dist <= maxDist) {
              bestDist = Math.min(bestDist, dist);
              if (bestDist === 1) break;
            }
          }
        }

        if (bestDist <= maxDist) {
          score = 10 + bestDist;
        } else {
          return null;
        }
      } else {
        return null;
      }

      return { item, score, label: String(rawLabel || "").trim() };
    })
    .filter(Boolean)
    .sort((a, b) => a.score - b.score || a.label.length - b.label.length || a.label.localeCompare(b.label));

  const seen = new Set();
  const out = [];
  for (const row of scored) {
    const key = row.label.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(row.item);
    if (out.length >= limit) break;
  }
  return out;
};
