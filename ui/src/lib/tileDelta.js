// What a verdict tile moved by, or null with no comparison: the tile minus the previous
// month's figure over the same accounts and days (`prev`). A view shows a comparison only
// when every account in it is compared, so the tile is the other side of the delta.
// The Stat tile draws it (components/ui/Stat.jsx); nothing is drawn for null.
export function tileDelta(verdict, key) {
  return verdict.prev ? verdict[key] - verdict.prev[key] : null
}
