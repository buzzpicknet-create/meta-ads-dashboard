// Explicit task ownership wins. Resolve legacy tasks only when one team is unambiguous.
// Personal tasks marked as locked must never inherit a new team through membership.
export function effectiveTaskTeam(alias = "t"): string {
  const t = alias;
  return `CASE WHEN ${t}.team_id IS NOT NULL OR ${t}.team_scope_locked THEN ${t}.team_id ELSE (
    SELECT CASE WHEN COUNT(*)=1 THEN MIN(bt.id) END
    FROM buyer_teams bt
    JOIN buyer_team_members bm ON bm.team_id=bt.id AND bm.user_id=${t}.assigned_to_id
    WHERE (
      (${t}.task_kind='daily_product_followup'
        AND EXISTS (
          SELECT 1 FROM inventory_media_assignments a
          WHERE a.is_active=TRUE AND a.inventory_product_id=${t}.inventory_product_id
            AND a.assigned_to_id=bt.leader_user_id
            AND (a.platform=${t}.platform OR EXISTS (
              SELECT 1 FROM task_platform_followups pf WHERE pf.task_id=${t}.id AND pf.platform=a.platform
            ))
        )
        AND NOT EXISTS (
          SELECT 1 FROM task_platform_followups pf WHERE pf.task_id=${t}.id AND NOT EXISTS (
            SELECT 1 FROM inventory_media_assignments a
            WHERE a.is_active=TRUE AND a.inventory_product_id=${t}.inventory_product_id
              AND a.assigned_to_id=bt.leader_user_id AND a.platform=pf.platform
          )
        ))
      OR (${t}.task_kind IS DISTINCT FROM 'daily_product_followup'
        AND (bt.leader_user_id=${t}.created_by_id OR NOT EXISTS (
          SELECT 1 FROM buyer_teams ct JOIN buyer_team_members cm ON cm.team_id=ct.id
          WHERE ct.leader_user_id=${t}.created_by_id AND cm.user_id=${t}.assigned_to_id
        )))
    )
  ) END`;
}
