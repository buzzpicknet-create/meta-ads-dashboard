import { JWT } from "google-auth-library";
import { promises as fs } from "fs";
import { join } from "path";
import { randomUUID } from "crypto";

const MAX_BYTES = 12 * 1024 * 1024;
const allowed = new Set(["image/jpeg","image/png","image/webp","image/gif"]);
export const validDriveId = (id: string) => /^[A-Za-z0-9_-]{10,200}$/.test(id);
export class DriveImportError extends Error {
  constructor(message: string, public status = 400) { super(message); }
}
type DriveFile = {id:string; name:string; mimeType:string; size?:string; parents?:string[]; trashed?:boolean; thumbnailLink?:string};
let client: JWT | undefined;
function serviceAccount() {
  const raw=process.env.GOOGLE_DRIVE_SERVICE_ACCOUNT_JSON;
  if (!raw) return null;
  try {
    const cfg=JSON.parse(raw);
    if (typeof cfg.client_email !== "string" || typeof cfg.private_key !== "string") return null;
    return {email:cfg.client_email,key:cfg.private_key};
  } catch { return null; }
}
export function driveConfig() {
  const account=serviceAccount();
  const hasApiKey=!!process.env.GOOGLE_API_KEY?.trim();
  return {configured:!!account||hasApiKey,mode:account?"service_account":hasApiKey?"api_key":null,service_account_email:account?.email??null};
}
async function accessToken() {
  const account=serviceAccount();
  if(!account) throw new DriveImportError("ربط Google Drive غير مكتمل. أضف GOOGLE_DRIVE_SERVICE_ACCOUNT_JSON في Render أولاً.",503);
  client??=new JWT({email:account.email,key:account.key,scopes:["https://www.googleapis.com/auth/drive.readonly"]});
  try {
    const {token}=await client.getAccessToken();
    if(token)return token;
  } catch {}
  throw new DriveImportError("تعذر تسجيل الدخول إلى Google Drive. راجع بيانات حساب الخدمة.",502);
}
export function folderIdFromLink(raw:string) {
  try {
    const u=new URL(raw.trim());
    if(u.protocol!=="https:"||u.hostname!=="drive.google.com")throw Error();
    const id=u.pathname.match(/(?:^|\/)folders\/([A-Za-z0-9_-]+)(?:\/|$)/)?.[1]??(u.pathname==="/open"?u.searchParams.get("id"):null);
    if(id&&validDriveId(id))return id;
  }catch{}
  throw new DriveImportError("الصق رابط فولدر Google Drive صحيح.");
}
async function driveFetch(path:string, params:Record<string,string>={}) {
  const url=new URL("https://www.googleapis.com/drive/v3/"+path);
  Object.entries(params).forEach(([k,v])=>url.searchParams.set(k,v));
  let r:Response;
  try {
    const headers:Record<string,string>={};
    if(serviceAccount())headers.authorization="Bearer "+await accessToken();
    else {
      const key=process.env.GOOGLE_API_KEY?.trim();
      if(!key)throw new DriveImportError("ربط Google Drive غير مكتمل. راجع إعدادات GOOGLE_API_KEY أو حساب الخدمة في Render.",503);
      url.searchParams.set("key",key);
    }
    r=await fetch(url,{headers,signal:AbortSignal.timeout(25000),redirect:"error"});
  }catch(e){
    if(e instanceof DriveImportError)throw e;
    throw new DriveImportError("تعذر الاتصال بـ Google Drive. حاول مرة أخرى.",502);
  }
  if(!r.ok){
    await r.body?.cancel().catch(()=>{});
    if(r.status===404||r.status===403)throw new DriveImportError(serviceAccount()?"الفولدر أو الصورة غير متاحين. شارك الفولدر مع حساب الخدمة بصلاحية Viewer وتأكد من تفعيل Drive API.":"الوصول للفولدر أو الصورة غير متاح بمفتاح API الحالي. استخدم فولدر مشارك بالفعل بصلاحية Anyone with the link — Viewer، أو اربط حساب خدمة للفولدر الخاص.",403);
    throw new DriveImportError("Google Drive لم يتمكن من إكمال الطلب ("+r.status+").",502);
  }
  return r;
}
async function metadata(id:string) {
  if(!validDriveId(id))throw new DriveImportError("معرف غير صالح");
  const r=await driveFetch("files/"+id,{fields:"id,name,mimeType,size,parents,trashed,thumbnailLink",supportsAllDrives:"true"});
  return await r.json() as DriveFile;
}
export async function listDriveImages(folderId:string,pageToken?:string) {
  const folder=await metadata(folderId);
  if(folder.trashed||folder.mimeType!=="application/vnd.google-apps.folder")throw new DriveImportError("الرابط ليس لفولدر صالح.");
  const types=[...allowed].map(t=>"mimeType = '"+t+"'").join(" or ");
  const r=await driveFetch("files",{q:"'"+folderId+"' in parents and trashed = false and ("+types+")",fields:"nextPageToken,files(id,name,mimeType,size)",pageSize:"200",orderBy:"name_natural",supportsAllDrives:"true",includeItemsFromAllDrives:"true",...(pageToken?{pageToken}: {})});
  const data=await r.json() as {files?:DriveFile[];nextPageToken?:string};
  return {folder_name:folder.name,files:(data.files??[]).filter(f=>validDriveId(f.id)&&allowed.has(f.mimeType)).map(f=>({id:f.id,name:f.name,mime_type:f.mimeType,size:Number(f.size??0),too_large:Number(f.size??0)>MAX_BYTES})),next_page_token:data.nextPageToken??null};
}
export async function checkDriveImage(folderId:string,id:string) {
  if(!validDriveId(folderId))throw new DriveImportError("معرف الفولدر غير صالح.");
  const file=await metadata(id);
  if(file.trashed||!allowed.has(file.mimeType))throw new DriveImportError("الصورة محذوفة أو صيغتها غير مدعومة.");
  // Public API-key file metadata may omit parents even though the folder listing
  // is accessible. Verify membership using the authoritative folder query instead
  // of trusting a client-provided file ID or dropping the membership check.
  let inside=file.parents?.includes(folderId)??false;
  if(!inside){
    const escapedName=file.name.replace(/\\/g,"\\\\").replace(/'/g,"\\'");
    let pageToken:string|undefined;
    do {
      const response=await driveFetch("files",{
        q:"'"+folderId+"' in parents and trashed = false and name = '"+escapedName+"'",
        fields:"nextPageToken,files(id)",pageSize:"100",
        supportsAllDrives:"true",includeItemsFromAllDrives:"true",
        ...(pageToken?{pageToken}:{})
      });
      const page=await response.json() as {files?:{id:string}[];nextPageToken?:string};
      inside=!!page.files?.some(f=>f.id===id);
      pageToken=page.nextPageToken;
    }while(!inside&&pageToken);
  }
  if(!inside)throw new DriveImportError("الصورة ليست داخل الفولدر المحدد.");
  if(Number(file.size??0)>MAX_BYTES)throw new DriveImportError("الصورة أكبر من 12 ميجابايت.");
  return file;
}
function signature(bytes:Buffer,mime:string) {
  if(mime==="image/jpeg")return bytes.length>3&&bytes[0]===255&&bytes[1]===216&&bytes[2]===255;
  if(mime==="image/png")return bytes.subarray(0,8).equals(Buffer.from([137,80,78,71,13,10,26,10]));
  if(mime==="image/gif")return ["GIF87a","GIF89a"].includes(bytes.subarray(0,6).toString("ascii"));
  if(mime==="image/webp")return bytes.subarray(0,4).toString()==="RIFF"&&bytes.subarray(8,12).toString()==="WEBP";
  return false;
}
async function boundedImage(r:Response,mime:string) {
  if(!r.body||Number(r.headers.get("content-length")??0)>MAX_BYTES){await r.body?.cancel().catch(()=>{});throw new DriveImportError("الصورة أكبر من 12 ميجابايت.");}
  const reader=r.body.getReader(),chunks:Uint8Array[]=[];
  let size=0;
  try {
    for(;;){const {done,value}=await reader.read();if(done)break;if(value){size+=value.length;if(size>MAX_BYTES)throw new DriveImportError("الصورة أكبر من 12 ميجابايت.");chunks.push(value);}}
  } finally { await reader.cancel().catch(()=>{}); }
  const bytes=Buffer.concat(chunks);
  if(!signature(bytes,mime))throw new DriveImportError("محتوى الصورة غير صالح.");
  return bytes;
}
export async function downloadDriveImage(file:DriveFile) {
  return boundedImage(await driveFetch("files/"+file.id,{alt:"media",supportsAllDrives:"true"}),file.mimeType);
}
export async function saveDriveImage(bytes:Buffer) {
  if(process.env.RENDER!=="true")throw new DriveImportError("التخزين الدائم غير متاح في هذه البيئة.",503);
  const dir=process.env.RENDER_OBJECT_UPLOAD_DIR||"/var/data/uploads";
  const id=randomUUID(),path=join(dir,id);
  await fs.mkdir(dir,{recursive:true});
  await fs.writeFile(path,bytes,{flag:"wx",mode:0o600});
  return {url:"/api/storage/objects/uploads/"+id,cleanup:()=>fs.rm(path,{force:true})};
}
export const driveSourceUrl=(id:string)=>"https://drive.google.com/file/d/"+id+"/view";
