export type ToolFilter = Pick<RegExp, 'test'>;

/** Apply exclusions after the inclusion filter, keeping both regexes independent. */
export function combineToolFilters(
  enabled?: ToolFilter,
  disabledPattern?: string
): ToolFilter | undefined {
  if (!disabledPattern) return enabled;
  const disabled = new RegExp(disabledPattern, 'i');
  return { test: (name) => (enabled?.test(name) ?? true) && !disabled.test(name) };
}
