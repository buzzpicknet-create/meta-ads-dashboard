import { Router } from "express";
import { pool, query } from "../lib/db.js";
import { requireAdmin } from "../lib/auth-middleware.js";
import { effectiveTaskTeam } from "../lib/team-task-scope.js";
const router = Router();
let initialized = false;
export async function initTeams() {
  if (initialized) return;
  await query("CREATE TABLE IF NOT EXISTS buyer_teams (id SERIAL PRIMARY KEY, name TEXT UNIQUE NOT NULL, leader_user_id INTEGER NOT NULL REFERENCES users(id))");
  await query("CREATE TABLE IF NOT EXISTS buyer_team_members (user_id INTEGER NOT NULL REFERENCES users(id), team_id INTEGER NOT NULL REFERENCES buyer_teams(id), PRIMARY KEY(user_id,team_id))");
  await query("CREATE TABLE IF NOT EXISTS buyer_team_reviews (id SERIAL PRIMARY KEY, team_id INTEGER REFERENCES buyer_teams(id), member_user_id INTEGER REFERENCES users(id), reviewer_user_id INTEGER REFERENCES users(id), speed INTEGER CHECK(speed BETWEEN 1 AND 10), accuracy INTEGER CHECK(accuracy BETWEEN 1 AND 10), followup INTEGER CHECK(followup BETWEEN 1 AND 10), notes TEXT, created_at TIMESTAMPTZ DEFAULT NOW())");
  await query("CREATE TABLE IF NOT EXISTS buyer_team_products (inventory_product_id INTEGER PRIMARY KEY, team_id INTEGER NOT NULL REFERENCES buyer_teams(id), assigned_at TIMESTAMPTZ DEFAULT NOW())");
  await query("ALTER TABLE buyer_team_reviews ADD COLUMN IF NOT EXISTS task_id INTEGER REFERENCES tasks(id)");
  await query("CREATE UNIQUE INDEX IF NOT EXISTS buyer_team_reviews_task_unique ON buyer_team_reviews(task_id) WHERE task_id IS NOT NULL");
  // Backfill teams created before team-owned products were introduced.
  // Existing ownership always wins; never move a product between teams silently.
  await query(`INSERT INTO buyer_team_products(inventory_product_id,team_id)
    SELECT DISTINCT ON (a.inventory_product_id) a.inventory_product_id,t.id
    FROM inventory_media_assignments a
    JOIN buyer_teams t ON t.leader_user_id=a.assigned_to_id
    WHERE a.is_active=TRUE AND a.inventory_product_id IS NOT NULL
    ORDER BY a.inventory_product_id,t.id
    ON CONFLICT(inventory_product_id) DO NOTHING`);
  await query("CREATE TABLE IF NOT EXISTS buyer_team_product_delegations (inventory_product_id INTEGER PRIMARY KEY REFERENCES buyer_team_products(inventory_product_id) ON DELETE CASCADE, assigned_to_id INTEGER NOT NULL REFERENCES users(id), assigned_at TIMESTAMPTZ NOT NULL DEFAULT NOW())");
  await query("CREATE TABLE IF NOT EXISTS buyer_team_platform_delegations (inventory_product_id INTEGER NOT NULL, team_id INTEGER NOT NULL REFERENCES buyer_teams(id), platform TEXT NOT NULL CHECK (platform IN ('meta','google','tiktok')), assigned_to_id INTEGER NOT NULL REFERENCES users(id), PRIMARY KEY (inventory_product_id,team_id,platform))");
  await query("ALTER TABLE tasks ADD COLUMN IF NOT EXISTS team_id INTEGER REFERENCES buyer_teams(id)");
  await query("ALTER TABLE tasks ADD COLUMN IF NOT EXISTS parent_task_id INTEGER REFERENCES tasks(id)");
  await query("ALTER TABLE tasks ADD COLUMN IF NOT EXISTS task_branch TEXT");
  await query("CREATE UNIQUE INDEX IF NOT EXISTS idx_tasks_parent_branch ON tasks(parent_task_id,task_branch) WHERE parent_task_id IS NOT NULL AND task_branch IS NOT NULL");
  // Freeze legacy task ownership before permitting any new multi-team membership.
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await client.query("SELECT pg_advisory_xact_lock(61583012)");
    const migrated = await client.query("SELECT 1 FROM schema_migrations WHERE id='multi_team_membership_v1'");
    if (!migrated.rowCount) {
      await client.query("ALTER TABLE tasks ADD COLUMN IF NOT EXISTS team_scope_locked BOOLEAN NOT NULL DEFAULT FALSE");
      await client.query(`UPDATE tasks t SET team_id=COALESCE(
        (SELECT r.team_id FROM buyer_team_reviews r WHERE r.task_id=t.id AND r.team_id IS NOT NULL),
        ${effectiveTaskTeam("t")},
        (SELECT CASE WHEN COUNT(*)=1 THEN MIN(m.team_id) END FROM buyer_team_members m WHERE m.user_id=t.assigned_to_id))
        WHERE t.team_id IS NULL AND NOT t.team_scope_locked`);
      await client.query("UPDATE tasks SET daily_team_key=team_id WHERE task_kind='daily_product_followup' AND team_id IS NOT NULL AND daily_team_key=0");
      await client.query("UPDATE tasks SET team_scope_locked=TRUE WHERE NOT team_scope_locked");
      await client.query("ALTER TABLE tasks ALTER COLUMN team_scope_locked SET DEFAULT TRUE");
      await client.query("ALTER TABLE buyer_team_members DROP CONSTRAINT IF EXISTS buyer_team_members_pkey");
      await client.query("ALTER TABLE buyer_team_members ADD CONSTRAINT buyer_team_members_pkey PRIMARY KEY(user_id,team_id)");
      await client.query("INSERT INTO buyer_team_members(user_id,team_id) SELECT leader_user_id,id FROM buyer_teams ON CONFLICT(user_id,team_id) DO NOTHING");
      await client.query("DROP INDEX IF EXISTS idx_tasks_daily_product_buyer_grouped");
      await client.query("INSERT INTO schema_migrations(id) VALUES ('multi_team_membership_v1')");
    }
    await client.query("CREATE INDEX IF NOT EXISTS idx_buyer_team_members_team ON buyer_team_members(team_id,user_id)");
    await client.query("COMMIT");
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally { client.release(); }
  initialized = true;
}
router.use("/teams", async (_req,res,next)=>{try{await initTeams();next();}catch(e){next(e);}});
router.get("/teams",async(req,res)=>{
 const teams=await query<any>("SELECT t.*,u.username AS leader_name FROM buyer_teams t JOIN users u ON u.id=t.leader_user_id WHERE $1::boolean OR t.leader_user_id=$2 OR EXISTS(SELECT 1 FROM buyer_team_members m WHERE m.team_id=t.id AND m.user_id=$2)",[req.session!.role==="admin",req.session!.userId]);
 const members=await query<any>("SELECT m.*,u.username FROM buyer_team_members m JOIN users u ON u.id=m.user_id");
 res.json(teams.map(t=>({...t,members:members.filter(m=>m.team_id===t.id)})));
});
router.post("/teams",requireAdmin,async(req,res)=>{
 const name=String(req.body.name||"").trim(),leader=Number(req.body.leader_user_id);
 if(!name||!Number.isSafeInteger(leader))return res.status(400).json({error:"Invalid team"});
 const validLeader=await query("SELECT 1 FROM users WHERE id=$1 AND role='media_buyer' AND deleted_at IS NULL",[leader]);
 if(!validLeader.length)return res.status(400).json({error:"Leader must be an active media buyer"});
 const [row]=await query<any>("INSERT INTO buyer_teams(name,leader_user_id) VALUES($1,$2) RETURNING *",[name,leader]);
 await query("INSERT INTO buyer_team_members(user_id,team_id) VALUES($1,$2) ON CONFLICT(user_id,team_id) DO NOTHING",[leader,row.id]);
 await query("INSERT INTO buyer_team_products(inventory_product_id,team_id) SELECT DISTINCT inventory_product_id,$1 FROM inventory_media_assignments WHERE assigned_to_id=$2 AND is_active=TRUE AND inventory_product_id IS NOT NULL ON CONFLICT(inventory_product_id) DO NOTHING",[row.id,leader]);
 res.status(201).json(row);
});
router.put("/teams/:id/members",requireAdmin,async(req,res)=>{
 const team=Number(req.params.id),user=Number(req.body.user_id);
 if(!Number.isSafeInteger(team)||!Number.isSafeInteger(user))return res.status(400).json({error:"Invalid team or user"});
 const existing=await query("SELECT 1 FROM users WHERE id=$1 AND role='media_buyer' AND deleted_at IS NULL",[user]);
 const target=await query("SELECT 1 FROM buyer_teams WHERE id=$1",[team]);
 if(!existing.length||!target.length)return res.status(404).json({error:"Team or buyer not found"});
 await query("INSERT INTO buyer_team_members(user_id,team_id) VALUES($1,$2) ON CONFLICT(user_id,team_id) DO NOTHING",[user,team]);
 res.json({success:true});
});
router.post("/teams/:id/reviews",(_req,res)=>res.status(410).json({error:"التقييم يتم من داخل التاسك المكتمل فقط"}));
router.put("/teams/:id/products/:productId/delegate",async(req,res)=>{
 const teamId=Number(req.params.id),productId=Number(req.params.productId),buyerId=req.body?.assigned_to_id==null?null:Number(req.body.assigned_to_id),uid=req.session!.userId;
 if(!Number.isSafeInteger(teamId)||!Number.isSafeInteger(productId)||productId===0||(buyerId!==null&&!Number.isSafeInteger(buyerId)))return res.status(400).json({error:"بيانات توزيع غير صحيحة"});
 const team=await query("SELECT 1 FROM buyer_teams WHERE id=$1 AND ($2::boolean OR leader_user_id=$3)",[teamId,req.session!.role==="admin",uid]);
 if(!team.length)return res.status(403).json({error:"توزيع المنتجات لقائد الفريق أو الأدمن فقط"});
 const owned=await query("SELECT 1 FROM buyer_team_products WHERE team_id=$1 AND inventory_product_id=$2",[teamId,productId]);
 if(!owned.length)return res.status(403).json({error:"المنتج مش تابع للفريق"});
 if(buyerId===null){await query("DELETE FROM buyer_team_product_delegations WHERE inventory_product_id=$1",[productId]);return res.json({success:true,assigned_to_id:null});}
 const member=await query("SELECT 1 FROM buyer_team_members m JOIN users u ON u.id=m.user_id WHERE m.team_id=$1 AND m.user_id=$2 AND u.deleted_at IS NULL",[teamId,buyerId]);
 if(!member.length)return res.status(400).json({error:"العضو مش تابع للفريق"});
 await query("INSERT INTO buyer_team_product_delegations(inventory_product_id,assigned_to_id) VALUES($1,$2) ON CONFLICT(inventory_product_id) DO UPDATE SET assigned_to_id=EXCLUDED.assigned_to_id,assigned_at=NOW()",[productId,buyerId]);
 res.json({success:true,assigned_to_id:buyerId});
});
router.put("/teams/:id/products/:productId/platform/:platform/delegate",async(req,res)=>{
 const team=Number(req.params.id),product=Number(req.params.productId),platform=String(req.params.platform),member=req.body?.assigned_to_id==null?null:Number(req.body.assigned_to_id);
 if(!Number.isSafeInteger(team)||!Number.isSafeInteger(product)||!["meta","google","tiktok"].includes(platform)||(member!==null&&!Number.isSafeInteger(member)))return res.status(400).json({error:"بيانات غير صحيحة"});
 const owner=await query("SELECT 1 FROM buyer_teams WHERE id=$1 AND ($2::boolean OR leader_user_id=$3)",[team,req.session!.role==="admin",req.session!.userId]);
 if(!owner.length)return res.status(403).json({error:"غير مسموح بالتوزيع لهذا الفريق"});
 const active=await query("SELECT 1 FROM inventory_media_assignments a JOIN buyer_teams t ON t.leader_user_id=a.assigned_to_id WHERE t.id=$1 AND a.inventory_product_id=$2 AND a.platform=$3 AND a.is_active=TRUE",[team,product,platform]);
 if(!active.length)return res.status(403).json({error:"هذه المنصة غير مسندة لفريقك"});
 if(member===null){await query("DELETE FROM buyer_team_platform_delegations WHERE team_id=$1 AND inventory_product_id=$2 AND platform=$3",[team,product,platform]);return res.json({success:true});}
 const allowed=await query("SELECT 1 FROM buyer_team_members m JOIN users u ON u.id=m.user_id WHERE m.team_id=$1 AND m.user_id=$2 AND u.deleted_at IS NULL",[team,member]);
 if(!allowed.length)return res.status(400).json({error:"العضو غير تابع لفريقك"});
 await query("INSERT INTO buyer_team_platform_delegations(inventory_product_id,team_id,platform,assigned_to_id) VALUES($1,$2,$3,$4) ON CONFLICT(inventory_product_id,team_id,platform) DO UPDATE SET assigned_to_id=EXCLUDED.assigned_to_id",[product,team,platform,member]);
 res.json({success:true});
});
router.get("/teams/:id/products",async(req,res)=>{
 const team=Number(req.params.id),uid=req.session!.userId;
 const access=await query("SELECT 1 FROM buyer_teams t WHERE t.id=$1 AND ($2::boolean OR t.leader_user_id=$3 OR EXISTS(SELECT 1 FROM buyer_team_members m WHERE m.team_id=t.id AND m.user_id=$3))",[team,req.session!.role==="admin",uid]);
 if(!access.length)return res.status(403).json({error:"Not authorized"});
 const rows=await query(`SELECT a.inventory_product_id,MAX(a.product_name) AS product_name,MAX(a.source_store) AS source_store,
 ARRAY_AGG(DISTINCT a.platform) AS platforms,
 jsonb_object_agg(a.platform, d.assigned_to_id) AS platform_delegations,
 MIN(d.assigned_to_id) AS assigned_to_id
 FROM inventory_media_assignments a JOIN buyer_teams t ON t.leader_user_id=a.assigned_to_id
 LEFT JOIN buyer_team_platform_delegations d ON d.inventory_product_id=a.inventory_product_id AND d.team_id=t.id AND d.platform=a.platform
 WHERE t.id=$1 AND a.is_active=TRUE GROUP BY a.inventory_product_id ORDER BY product_name`,[team]);
 res.json(rows);
});
router.put("/teams/:id/products/:productId",requireAdmin,async(req,res)=>{
 const team=Number(req.params.id),product=Number(req.params.productId);
 if(!Number.isSafeInteger(team)||!Number.isSafeInteger(product))return res.status(400).json({error:"Invalid identifiers"});
 const exists=await query("SELECT 1 FROM buyer_teams WHERE id=$1",[team]);
 if(!exists.length)return res.status(404).json({error:"Team not found"});
 const row=await query("SELECT 1 FROM inventory_media_assignments WHERE inventory_product_id=$1 LIMIT 1",[product]);
 if(!row.length)return res.status(404).json({error:"Product not found"});
 await query("INSERT INTO buyer_team_products(inventory_product_id,team_id) VALUES($1,$2) ON CONFLICT(inventory_product_id) DO UPDATE SET team_id=EXCLUDED.team_id",[product,team]);
 res.json({success:true});
});
router.patch("/teams/:id/tasks/:taskId/assign",async(req,res)=>{
 const team=Number(req.params.id),task=Number(req.params.taskId),buyer=Number(req.body?.assigned_to_id),uid=req.session!.userId;
 if(![team,task,buyer].every(Number.isSafeInteger)||team<=0||task<=0||buyer<=0)return res.status(400).json({error:"بيانات غير صحيحة"});
 const leader=await query("SELECT 1 FROM buyer_teams WHERE id=$1 AND ($2::boolean OR leader_user_id=$3)",[team,req.session!.role==="admin",uid]);
 if(!leader.length)return res.status(403).json({error:"إعادة الإسناد لقائد الفريق أو الأدمن فقط"});
 const [member]=await query<{username:string}>("SELECT u.username FROM buyer_team_members m JOIN users u ON u.id=m.user_id WHERE m.team_id=$1 AND m.user_id=$2 AND u.deleted_at IS NULL",[team,buyer]);
 if(!member)return res.status(400).json({error:"العضو خارج الفريق"});
 const [target]=await query<any>("SELECT id,assigned_to_id,inventory_product_id,task_kind,status,platform,team_id FROM tasks WHERE id=$1",[task]);
 if(!target)return res.status(404).json({error:"المهمة غير موجودة"});
 if(target.team_id!==team)return res.status(403).json({error:"المهمة ليست تابعة لهذا الفريق"});
 if(target.task_kind!=="daily_product_followup")return res.status(400).json({error:"هذا الخيار للمهام اليومية فقط"});
 if(!["pending","in_progress"].includes(target.status))return res.status(409).json({error:"لا يمكن إعادة توزيع مهمة مكتملة أو منتهية"});
 // Verify the team actually owns an active platform for this product. This is safe for shared products.
 const owned=await query("SELECT 1 FROM inventory_media_assignments a JOIN buyer_teams t ON t.leader_user_id=a.assigned_to_id WHERE t.id=$1 AND a.inventory_product_id=$2 AND a.is_active=TRUE LIMIT 1",[team,target.inventory_product_id]);
 if(!owned.length)return res.status(403).json({error:"المنتج ليس تابعًا لهذا الفريق"});
 // Never allow moving work already assigned to another team's member.
 const previous=await query("SELECT 1 FROM buyer_team_members WHERE team_id=$1 AND user_id=$2",[team,target.assigned_to_id]);
 if(!previous.length)return res.status(403).json({error:"هذه المهمة مسندة لعضو خارج فريقك"});
 const [updated]=await query("UPDATE tasks SET assigned_to_id=$2,assigned_to_name=$3,updated_at=NOW() WHERE id=$1 AND team_id=$4 AND status IN ('pending','in_progress') RETURNING *",[task,buyer,member.username,team]);
 res.json(updated);
});
router.patch("/teams/:id",requireAdmin,async(req,res)=>{
 const team=Number(req.params.id),name=String(req.body?.name||"").trim(),leader=Number(req.body?.leader_user_id);
 if(!Number.isSafeInteger(team)||!Number.isSafeInteger(leader)||!name)return res.status(400).json({error:"بيانات الفريق غير صحيحة"});
 const valid=await query("SELECT 1 FROM users WHERE id=$1 AND role='media_buyer' AND deleted_at IS NULL",[leader]);
 if(!valid.length)return res.status(400).json({error:"قائد الفريق غير صالح"});
 const [result]=await query("UPDATE buyer_teams SET name=$2,leader_user_id=$3 WHERE id=$1 RETURNING *",[team,name,leader]);
 if(!result)return res.status(404).json({error:"الفريق غير موجود"});
 await query("INSERT INTO buyer_team_members(user_id,team_id) VALUES($1,$2) ON CONFLICT(user_id,team_id) DO NOTHING",[leader,team]);
 res.json(result);
});
router.delete("/teams/:id",requireAdmin,async(req,res,next)=>{
 const teamId=Number(req.params.id);
 if(!Number.isSafeInteger(teamId)||teamId<=0)return res.status(400).json({error:"رقم الفريق غير صحيح"});
 const client=await pool.connect();
 try{
  await client.query("BEGIN");
  const {rows:[team]}=await client.query<{id:number;leader_user_id:number}>("SELECT id,leader_user_id FROM buyer_teams WHERE id=$1 FOR UPDATE",[teamId]);
  if(!team){await client.query("ROLLBACK");return res.status(404).json({error:"الفريق غير موجود"});}
  // Preserve assigned tasks; convert unassigned team tasks into the former leader's personal tasks.
  const {rows:[leader]}=await client.query<{username:string}>("SELECT username FROM users WHERE id=$1",[team.leader_user_id]);
  await client.query(`UPDATE tasks SET assigned_to_id=$2,assigned_to_name=$3
    WHERE team_id=$1 AND assigned_to_id IS NULL`,[teamId,team.leader_user_id,leader.username]);
  await client.query("UPDATE tasks SET team_id=NULL WHERE team_id=$1",[teamId]);
  // Keep historical reviews, without a reference to a deleted team.
  await client.query("UPDATE buyer_team_reviews SET team_id=NULL WHERE team_id=$1",[teamId]);
  await client.query("DELETE FROM buyer_team_platform_delegations WHERE team_id=$1",[teamId]);
  await client.query("DELETE FROM buyer_team_products WHERE team_id=$1",[teamId]);
  await client.query("DELETE FROM buyer_team_members WHERE team_id=$1",[teamId]);
  await client.query("DELETE FROM buyer_teams WHERE id=$1",[teamId]);
  await client.query("COMMIT");
  res.json({success:true,former_leader_user_id:team.leader_user_id});
 }catch(error){await client.query("ROLLBACK");next(error);}
 finally{client.release();}
});
router.delete("/teams/:id/members/:userId",requireAdmin,async(req,res)=>{
 const team=Number(req.params.id),user=Number(req.params.userId);
 if(!Number.isSafeInteger(team)||!Number.isSafeInteger(user))return res.status(400).json({error:"معرّف غير صالح"});
 const leader=await query("SELECT 1 FROM buyer_teams WHERE id=$1 AND leader_user_id=$2",[team,user]);
 if(leader.length)return res.status(400).json({error:"غيّر قائد الفريق أولًا قبل إزالته"});
 const client=await pool.connect();
 try {
  await client.query("BEGIN");
  await client.query("DELETE FROM buyer_team_platform_delegations WHERE team_id=$1 AND assigned_to_id=$2",[team,user]);
  await client.query("DELETE FROM buyer_team_product_delegations d USING buyer_team_products p WHERE d.inventory_product_id=p.inventory_product_id AND p.team_id=$1 AND d.assigned_to_id=$2",[team,user]);
  await client.query("DELETE FROM buyer_team_members WHERE team_id=$1 AND user_id=$2",[team,user]);
  await client.query("COMMIT");
 } catch(error){await client.query("ROLLBACK");throw error;} finally{client.release();}
 res.json({success:true});
});
router.get("/teams/task-reviews/:taskId",async(req,res)=>{
 const task=Number(req.params.taskId);
 if(!Number.isSafeInteger(task))return res.status(400).json({error:"رقم التاسك غير صحيح"});
 const [target]=await query<any>("SELECT assigned_to_id,team_id FROM tasks WHERE id=$1",[task]);
 if(!target)return res.status(404).json({error:"التاسك غير موجود"});
 const uid=req.session!.userId;
 const access=await query("SELECT 1 FROM buyer_teams WHERE id=$1 AND leader_user_id=$2",[target.team_id,uid]);
 if(req.session!.role!=="admin"&&target.assigned_to_id!==uid&&!access.length)return res.status(403).json({error:"غير مصرح"});
 res.json(await query("SELECT r.*,u.username AS reviewer_name FROM buyer_team_reviews r JOIN users u ON u.id=r.reviewer_user_id WHERE task_id=$1",[task]));
});
router.post("/teams/task-reviews/:taskId",async(req,res)=>{
 const task=Number(req.params.taskId),uid=req.session!.userId;
 if(!Number.isSafeInteger(task))return res.status(400).json({error:"رقم التاسك غير صحيح"});
 const [target]=await query<any>("SELECT id,assigned_to_id,status,team_id FROM tasks WHERE id=$1",[task]);
 if(!target)return res.status(404).json({error:"التاسك غير موجود"});
 if(target.status!=="completed")return res.status(400).json({error:"التقييم متاح بعد إكمال التاسك فقط"});
 if(!target.assigned_to_id)return res.status(400).json({error:"التاسك غير مسند لعضو"});
 const [team]=await query<any>("SELECT id FROM buyer_teams WHERE id=$1 AND leader_user_id=$2",[target.team_id,uid]);
 if(req.session!.role!=="admin"&&!team)return res.status(403).json({error:"التقييم لقائد الفريق أو الأدمن فقط"});
 const scores=[req.body?.speed,req.body?.accuracy,req.body?.followup].map(Number);
 if(scores.some(s=>!Number.isInteger(s)||s<1||s>10))return res.status(400).json({error:"كل معيار من 1 إلى 10 نقاط"});
 const [row]=await query("INSERT INTO buyer_team_reviews(task_id,team_id,member_user_id,reviewer_user_id,speed,accuracy,followup,notes) VALUES($1,$2,$3,$4,$5,$6,$7,$8) ON CONFLICT(task_id) WHERE task_id IS NOT NULL DO UPDATE SET speed=EXCLUDED.speed,accuracy=EXCLUDED.accuracy,followup=EXCLUDED.followup,notes=EXCLUDED.notes,reviewer_user_id=EXCLUDED.reviewer_user_id,team_id=EXCLUDED.team_id RETURNING *",[task,target.team_id,target.assigned_to_id,uid,...scores,String(req.body?.notes||"").slice(0,2000)]);
 res.json(row);
});

router.patch("/teams/:id/manual-tasks/:taskId/assign",async(req,res)=>{
 const team=Number(req.params.id),task=Number(req.params.taskId),member=Number(req.body?.assigned_to_id);
 if(![team,task,member].every(Number.isSafeInteger))return res.status(400).json({error:"بيانات غير صحيحة"});
 const allowed=await query("SELECT 1 FROM buyer_teams WHERE id=$1 AND ($2::boolean OR leader_user_id=$3)",[team,req.session!.role==="admin",req.session!.userId]);
 if(!allowed.length)return res.status(403).json({error:"ليس لديك صلاحية توزيع مهام هذا الفريق"});
 const [buyer]=await query<{username:string}>("SELECT u.username FROM buyer_team_members m JOIN users u ON u.id=m.user_id WHERE m.team_id=$1 AND m.user_id=$2 AND u.deleted_at IS NULL",[team,member]);
 if(!buyer)return res.status(400).json({error:"العضو ليس تابعًا لهذا الفريق"});
 const [result]=await query("UPDATE tasks SET assigned_to_id=$3,assigned_to_name=$4,updated_at=NOW() WHERE id=$1 AND team_id=$2 AND task_kind IS DISTINCT FROM 'daily_product_followup' AND status IN ('pending','in_progress') RETURNING *",[task,team,member,buyer.username]);
 if(!result)return res.status(404).json({error:"المهمة غير موجودة في الفريق أو لم تعد قابلة للتوزيع"});
 res.json(result);
});
router.post("/teams/:id/manual-tasks/:taskId/branches",async(req,res)=>{
 const teamId=Number(req.params.id),parentId=Number(req.params.taskId),userId=req.session!.userId;
 if(!Number.isSafeInteger(teamId)||!Number.isSafeInteger(parentId))return res.status(400).json({error:"بيانات غير صحيحة"});
 const [leader]=await query<{leader_user_id:number}>("SELECT leader_user_id FROM buyer_teams WHERE id=$1 AND ($2::boolean OR leader_user_id=$3)",[teamId,req.session!.role==="admin",userId]);
 if(!leader)return res.status(403).json({error:"التوزيع لقائد الفريق فقط"});
 const [parent]=await query<any>(`SELECT * FROM tasks WHERE id=$1 AND parent_task_id IS NULL
   AND task_kind IS DISTINCT FROM 'daily_product_followup'
   AND task_kind IS DISTINCT FROM 'team_parent_distributed'
   AND ((team_id=$2 AND assigned_to_id IS NULL)
     OR (inventory_product_id IS NOT NULL AND assigned_to_id=$3
       AND status IN ('pending','in_progress') AND (team_id IS NULL OR team_id=$2)))`,
   [parentId,teamId,leader.leader_user_id]);
 if(!parent)return res.status(404).json({error:"المهمة مش موجودة أو اتوزعت بالفعل"});
 const allowed=parent.inventory_product_id?["creative","landing","campaign"]:["creative","ad_copy","campaign"];
 const branches=req.body?.branches;
 if(!Array.isArray(branches)||branches.length!==3||branches.some((b:any)=>!allowed.includes(b?.key)||!Number.isSafeInteger(Number(b?.assigned_to_id)))||new Set(branches.map((b:any)=>b.key)).size!==3)return res.status(400).json({error:"يجب توزيع الفروع الثلاثة على أعضاء الفريق"});
 const members=await query<{id:number;username:string}>("SELECT u.id,u.username FROM users u JOIN buyer_team_members m ON m.user_id=u.id WHERE m.team_id=$1 AND u.deleted_at IS NULL",[teamId]);
 const names=new Map(members.map(m=>[m.id,m.username]));
 if(branches.some((b:any)=>!names.has(Number(b.assigned_to_id))))return res.status(400).json({error:"أحد الأعضاء خارج الفريق"});
 const labels:Record<string,string>={creative:"كريتف",landing:"لاندينج",ad_copy:"أد كوبي",campaign:"كامبين"};
 const created=[];
 for(const b of branches){
   const id=Number(b.assigned_to_id);
   const [row]=await query<any>(`INSERT INTO tasks(title,product_name,assigned_to_id,assigned_to_name,deadline,success_metric,notes,created_by_id,created_by_name,team_id,parent_task_id,task_branch)
   VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)
   ON CONFLICT(parent_task_id,task_branch) WHERE parent_task_id IS NOT NULL AND task_branch IS NOT NULL
   DO UPDATE SET assigned_to_id=EXCLUDED.assigned_to_id,assigned_to_name=EXCLUDED.assigned_to_name RETURNING *`,
   [`${parent.title} — ${labels[b.key]}`,parent.product_name,id,names.get(id),parent.deadline,parent.success_metric,parent.notes,parent.created_by_id,parent.created_by_name,teamId,parentId,b.key]);
   created.push(row);
 }
 await query("UPDATE tasks SET task_kind=$2,team_id=$3,updated_at=NOW() WHERE id=$1", [parentId,"team_parent_distributed",teamId]);
 res.json({tasks:created});
});
export default router;
