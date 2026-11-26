// 状态前缀后必须紧跟汉字，避免误伤拼音缩写及英文名；仅在原查询无结果时回退。
const NAME_PREFIX = /^(?:S\*ST|\*ST|SST|ST|XD|XR|DR|N|C)(?=\p{Script=Han})/iu
export function stripSecurityNamePrefix(query: string): string {
  return query.replace(NAME_PREFIX, '')
}
