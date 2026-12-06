// Some things she sells never run out: gift cards, Advent boxes, fees, shipping. They never get
// "how are you liking it" check-ins or "running low" reminders.
export const NOT_CONSUMABLE = /gift\s*card|e-?gift|advent|\bfees?\b|shipping|handling|sales tax|\btax\b|\btip\b|donation|gift wrap/i;

export const isConsumable = (name: string | null | undefined) => !NOT_CONSUMABLE.test(name ?? "");

/** The same test in SQL, for a lower-cased name column. Keep in step with NOT_CONSUMABLE. */
export const notConsumableSql = (col: string) => {
  const c = `(' ' || lower(${col}) || ' ')`;
  return `(${c} LIKE '%gift card%' OR ${c} LIKE '%giftcard%' OR ${c} LIKE '%egift%' OR ${c} LIKE '%e-gift%'
    OR ${c} LIKE '%advent%' OR ${c} LIKE '% fee %' OR ${c} LIKE '% fees %' OR ${c} LIKE '%shipping%' OR ${c} LIKE '%handling%'
    OR ${c} LIKE '% tax %' OR ${c} LIKE '% tip %' OR ${c} LIKE '%donation%' OR ${c} LIKE '%gift wrap%')`;
};
