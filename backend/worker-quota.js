// Mentora Worker quota JWT — PREPARE, non deploye tant que secrets Cloudflare absents.
// Secrets a poser dans Cloudflare (jamais dans Git) : SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY, GEMINI_API_KEY.
// Verifie le JWT Supabase, lit profiles.plan/ex_modes + usage, refuse si quota depasse,
// puis seulement appelle Gemini/FLUX. Sans ces secrets, ne pas deployer : aucun faux quota.
const LIMITS={gratuit:100,p999:1000,p2999:4000,p4999:Infinity,patron:Infinity};
async function requireUser(req,env){
  const auth=req.headers.get("Authorization")||"";
  if(!auth.startsWith("Bearer "))return null;
  const r=await fetch(env.SUPABASE_URL+"/auth/v1/user",{headers:{Authorization:auth,apikey:env.SUPABASE_SERVICE_ROLE_KEY}});
  return r.ok?await r.json():null;
}
async function profileAndUsage(env,userId){
  const h={apikey:env.SUPABASE_SERVICE_ROLE_KEY,Authorization:"Bearer "+env.SUPABASE_SERVICE_ROLE_KEY};
  const [p,u]=await Promise.all([
    fetch(env.SUPABASE_URL+"/rest/v1/profiles?id=eq."+userId+"&select=plan,ex_modes,email",{headers:h}).then(r=>r.json()),
    fetch(env.SUPABASE_URL+"/rest/v1/usage?user_id=eq."+userId+"&select=*",{headers:h}).then(r=>r.json())]);
  return{profile:p&&p[0],usage:u&&u[0]};
}
export default{async fetch(req,env){
  if(!env.SUPABASE_URL||!env.SUPABASE_SERVICE_ROLE_KEY)
    return Response.json({error:"quota-server-not-configured"},{status:503});
  const user=await requireUser(req,env);
  if(!user)return Response.json({error:"auth-required"},{status:401});
  const {profile,usage}=await profileAndUsage(env,user.id);
  const plan=(profile&&profile.plan)||"gratuit";
  const used=Number((usage&&usage.percent_used)||0);
  if(used>=LIMITS[plan])return Response.json({error:"quota",plan,used},{status:429});
  return Response.json({ok:true,plan,used,note:"Brancher ici l'appel Gemini/FLUX existant + increment usage service-role."});
}};
