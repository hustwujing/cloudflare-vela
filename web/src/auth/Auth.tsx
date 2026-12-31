import { useState } from "react";
import { ArrowRight } from "lucide-react";
import { request, explain, type User } from "../api/client";
import { Brand } from "../components/Brand";
export function Auth({ login }: { login: (u: User) => void }) {
  const [register, setRegister] = useState(false),
    [busy, setBusy] = useState(false),
    [error, setError] = useState("");
  return (
    <main className="gate">
      <form
        onSubmit={async (e) => {
          e.preventDefault();
          const data = new FormData(e.currentTarget);
          const username = String(data.get("username")),
            password = String(data.get("password"));
          if (!/^[A-Za-z0-9][A-Za-z0-9._-]{2,63}$/.test(username))
            return setError("用户名需为 3–64 位，以字母或数字开头，可含 . _ -");
          if ([...password].length < 12 || [...password].length > 256)
            return setError("密码需为 12–256 个字符");
          setBusy(true);
          setError("");
          try {
            const credentials = { username, password };
            if (register) {
              await request("auth/register", credentials);
              setRegister(false);
            }
            login(await request<User>("auth/login", credentials));
          } catch (e) {
            setError(explain(e));
          } finally {
            setBusy(false);
          }
        }}
      >
        <Brand />
        <h1>{register ? "创建账号" : "欢迎回来"}</h1>
        <p>{register ? "注册后将自动登录" : "登录你的 Codex 工作台"}</p>
        <label>
          用户名
          <input name="username" autoComplete="username" placeholder="输入用户名" />
        </label>
        <label>
          密码
          <input
            type="password"
            name="password"
            autoComplete={register ? "new-password" : "current-password"}
            placeholder="至少 12 个字符"
          />
        </label>
        {error && <p role="alert">{error}</p>}
        <button className="primary" disabled={busy}>
          {register ? "注册" : "登录"}
          <ArrowRight />
        </button>
        <footer>
          {register ? "已有账号？" : "没有账号？"}
          <button
            type="button"
            disabled={busy}
            onClick={() => {
              setRegister(!register);
              setError("");
            }}
          >
            {register ? "登录" : "注册"}
          </button>
        </footer>
      </form>
    </main>
  );
}
