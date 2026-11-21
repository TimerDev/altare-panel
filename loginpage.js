const LOGIN_HTML = `<!DOCTYPE html>
<html lang="zh-CN"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>登录 - Altare 面板</title>
<style>
*{box-sizing:border-box;margin:0;padding:0}
body{font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',sans-serif;background:#0f1117;color:#e4e6eb;
display:flex;align-items:center;justify-content:center;min-height:100vh;padding:20px}
.box{background:#1a1d26;border:1px solid #252932;border-radius:12px;padding:32px;width:100%;max-width:380px}
h1{font-size:19px;margin-bottom:6px;font-weight:600}
p.sub{color:#8b8f9a;font-size:13px;margin-bottom:24px}
label{display:block;font-size:12px;color:#8b8f9a;margin-bottom:6px;font-weight:500}
input{width:100%;background:#0e1117;border:1px solid #2a2f3a;border-radius:6px;padding:10px 12px;
color:#e4e6eb;font-size:14px;margin-bottom:16px;outline:none}
input:focus{border-color:#2563eb}
button{width:100%;background:#2563eb;color:#fff;border:0;padding:11px;border-radius:6px;
font-size:14px;font-weight:500;cursor:pointer}
button:hover{background:#1d4ed8}
button:disabled{background:#374151;cursor:not-allowed}
.err{color:#f87171;font-size:13px;margin-top:14px;min-height:18px}
.hint{color:#6b7280;font-size:12px;margin-top:18px;line-height:1.6}
</style></head>
<body>
<div class="box">
  <h1>Altare 面板</h1>
  <p class="sub">请输入面板账号密码</p>
  <form id="f">
    <label>用户名</label>
    <input id="u" autocomplete="username" autofocus required>
    <label>密码</label>
    <input id="p" type="password" autocomplete="current-password" required>
    <button type="submit" id="btn">登录</button>
  </form>
  <div class="err" id="err"></div>
  <div class="hint">登录后会话保持 7 天</div>
</div>
<script>
async function doLogin(u, p){
  const r = await fetch('/api/panel/login', {
    method:'POST', headers:{'Content-Type':'application/json'},
    body: JSON.stringify({ user:u, password:p })
  });
  return r.json();
}
document.getElementById('f').onsubmit = async (e) => {
  e.preventDefault();
  const btn = document.getElementById('btn'), err = document.getElementById('err');
  btn.disabled = true; btn.textContent = '登录中...'; err.textContent = '';
  try {
    const d = await doLogin(
      document.getElementById('u').value.trim(),
      document.getElementById('p').value
    );
    if (d.ok) { location.href = '/'; return; }
    err.textContent = d.error || '登录失败';
  } catch(ex){ err.textContent = '请求失败: ' + ex.message; }
  btn.disabled = false; btn.textContent = '登录';
};
</script></body></html>`;

module.exports = { LOGIN_HTML };
