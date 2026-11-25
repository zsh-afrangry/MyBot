const messages = new Map([
  ['files_t2_readonly_denied', '这个位置只允许读取。可以在允许写入的目录保存修改后的副本。'],
  ['files_redline_denied', '这个路径受保护，无法进行这项操作。请改用已授权的普通目录。'],
  ['files_tier_root_protected', '不能直接清理这个根目录。请指定要处理的具体子目录。'],
  ['files_confirmation_required', '这项批量或敏感修改需要先查看预览并确认。'],
  ['lease_quota_exceeded', '这次任务授权的操作次数或字节额度不足。请缩小范围，或重新确认授权。'],
  ['lease_expired', '这次任务授权已过期。继续操作前需要重新确认授权。'],
  ['lease_scope_violation', '这条路径超出了当前任务授权的范围。请核对目标目录。'],
  ['lease_action_not_covered', '当前任务授权未包含这项操作。继续前需要确认对应授权。'],
  ['registered_checks_failed', '登记的项目检查未通过。请先查看失败的检查项。'],
  ['candidate_checks_failed', '候选改动的检查未通过，无法合入。'],
  ['self_maintenance_protected_diff', '候选改动触及受保护的配置，无法生成合入预览。'],
]);

export function operationFailureMessage(code) {
  return messages.get(code);
}
