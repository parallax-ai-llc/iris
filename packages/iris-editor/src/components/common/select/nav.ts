// 정본은 packages/select-menu 다. 공개 저장소로 나가는 이 패키지는 비공개 패키지를 의존할 수 없어 복사해 둔다.
/** 목록 탐색 규칙. 화면과 떨어진 순수 함수라 따로 시험한다. */

export interface NavItem {
  text: string;
  disabled?: boolean;
}

/** from 에서 dir 쪽으로 가장 가까운 고를 수 있는 항목. 끝에 닿으면 그 자리에 머문다. */
export function step(items: readonly NavItem[], from: number, dir: 1 | -1): number {
  for (let i = from + dir; i >= 0 && i < items.length; i += dir) {
    if (!items[i].disabled) return i;
  }
  return from >= 0 && from < items.length && !items[from].disabled ? from : edge(items, dir === 1 ? 'first' : 'last');
}

/** 처음 또는 마지막으로 고를 수 있는 항목, 없으면 -1. */
export function edge(items: readonly NavItem[], which: 'first' | 'last'): number {
  if (which === 'first') {
    for (let i = 0; i < items.length; i++) if (!items[i].disabled) return i;
  } else {
    for (let i = items.length - 1; i >= 0; i--) if (!items[i].disabled) return i;
  }
  return -1;
}

/**
 * 글자를 쳐서 고르기. from 다음 항목부터 한 바퀴 돌며 query 로 시작하는 첫 항목을 찾는다.
 * 같은 글자를 거듭 치면 그 글자로 시작하는 항목을 차례로 돈다.
 */
export function typeahead(items: readonly NavItem[], query: string, from: number): number {
  const q = query.toLocaleLowerCase();
  if (!q) return -1;
  const repeated = q.length > 1 && [...q].every(ch => ch === q[0]);
  const needle = repeated ? q[0] : q;
  const start = repeated || q.length === 1 ? from + 1 : from;
  for (let n = 0; n < items.length; n++) {
    const i = (((start + n) % items.length) + items.length) % items.length;
    const item = items[i];
    if (!item.disabled && item.text.trim().toLocaleLowerCase().startsWith(needle)) return i;
  }
  return -1;
}

/** 트리거 아래(자리가 없으면 위)에 목록을 놓을 좌표. 모두 화면(viewport) 기준 px. */
export function placeList(
  trigger: { top: number; bottom: number; left: number; width: number },
  list: { width: number; height: number },
  viewport: { width: number; height: number },
  gap = 4,
  margin = 8,
): { top: number; left: number; maxHeight: number; above: boolean } {
  const below = viewport.height - trigger.bottom - gap - margin;
  const above = trigger.top - gap - margin;
  const goAbove = list.height > below && above > below;
  const maxHeight = Math.max(80, goAbove ? above : below);
  const height = Math.min(list.height, maxHeight);
  const top = goAbove ? trigger.top - gap - height : trigger.bottom + gap;
  const width = Math.max(list.width, trigger.width);
  const left = Math.min(Math.max(margin, trigger.left), Math.max(margin, viewport.width - margin - width));
  return { top, left, maxHeight, above: goAbove };
}
