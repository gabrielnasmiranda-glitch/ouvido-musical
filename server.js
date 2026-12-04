const http = require("http");
const fs = require("fs");
const path = require("path");
const crypto = require("crypto")

const { Pool } = require("pg");

const pool = new Pool({
  connectionString: process.env.DATABASE_URL,
  ssl: {
    rejectUnauthorized: false
  }
});

async function criarTabelas() {
  await pool.query(`
    CREATE TABLE IF NOT EXISTS users (
      id INTEGER GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
      username TEXT NOT NULL UNIQUE,
      password_hash TEXT NOT NULL,
      is_admin INTEGER NOT NULL DEFAULT 0,
      created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP
    );

    CREATE UNIQUE INDEX IF NOT EXISTS users_username_lower_unique
    ON users (LOWER(username));

    CREATE TABLE IF NOT EXISTS scores (
      user_id INTEGER PRIMARY KEY,
      scores_json JSONB NOT NULL DEFAULT '{}',
      updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
      FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
    );

    CREATE TABLE IF NOT EXISTS sessions (
      token_hash TEXT PRIMARY KEY,
      user_id INTEGER NOT NULL,
      expires_at TIMESTAMP NOT NULL,
      FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
    );
  `);
}

function hashPassword(password, salt = crypto.randomBytes(16).toString("hex")) {
  const hash = crypto.scryptSync(password, salt, 64).toString("hex");
  return `${salt}:${hash}`;
}

function checkPassword(password, stored) {
  const [salt, hash] = String(stored).split(":");

  if (!salt || !hash || !/^[a-f0-9]{128}$/i.test(hash)) {
    return false;
  }

  const calculated = crypto.scryptSync(password, salt, 64).toString("hex");

  return crypto.timingSafeEqual(
    Buffer.from(hash, "hex"),
    Buffer.from(calculated, "hex")
  );
}

function sendJson(res, status, dados) {
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
  });
  res.end(JSON.stringify(dados));
}


function definirCookieSessao(res, token) {
  res.setHeader(
    "Set-Cookie",
    `om_session=${token}; HttpOnly; Secure; SameSite=Lax; Path=/; Max-Age=604800`
  );
}

function lerCookie(req, nome) {
  const cookies = req.headers.cookie || "";

  const cookieEncontrado = cookies
    .split(";")
    .map(cookie => cookie.trim())
    .find(cookie => cookie.startsWith(`${nome}=`));

  return cookieEncontrado
    ? cookieEncontrado.slice(nome.length + 1)
    : "";
}

function readJson(req) {
  return new Promise((resolve, reject) => {
    let body = "";
    let excedeuLimite = false;

    req.on("data", (chunk) => {
      if (excedeuLimite) return;

      body += chunk;

      if (Buffer.byteLength(body, "utf8") > 2_000_000) {
        excedeuLimite = true;
        const erro = new Error("Corpo da requisicao excede o limite.");
        erro.statusCode = 413;
        reject(erro);
      }
    });

    req.on("end", () => {
      if (excedeuLimite) return;

      try {
        resolve(body ? JSON.parse(body) : {});
      } catch (error) {
        reject(error);
      }
    });
  });
}

async function handleApi(req, res, url) {

  if (url === "/api/register" && req.method === "POST") {
    const dados = await readJson(req);
    const username = String(dados.username || "").trim();
    const password = String(dados.password || "");

    if (!username || !password) {
      return sendJson(res, 400, { error: "Informe usuario e senha." });
    }

    if (username.length > 50) {
      return sendJson(res, 400, {
        error: "Usuario deve ter no maximo 50 caracteres."
      });
    }

    if (password.length < 8) {
      return sendJson(res, 400, {
        error: "A senha deve ter pelo menos 8 caracteres."
      });
    }

    if (password.length > 128) {
      return sendJson(res, 400, {
        error: "A senha deve ter no maximo 128 caracteres."
      });
    }

    const client = await pool.connect();

    try {
      await client.query("BEGIN");

      const result = await client.query(
        `INSERT INTO users (username, password_hash, is_admin)
         VALUES ($1, $2, 0)
         RETURNING id`,
        [username, hashPassword(password)]
      );

      await client.query(
        "INSERT INTO scores (user_id, scores_json) VALUES ($1, '{}')",
        [result.rows[0].id]
      );

      await client.query("COMMIT");

      return sendJson(res, 201, { usuario: username });

    } catch (error) {
      try {
        await client.query("ROLLBACK");
      } catch (rollbackError) {
        console.error("Erro ao desfazer cadastro:", rollbackError);
      }

      if (error.code === "23505") {
        return sendJson(res, 409, {
          error: "Esse usuario ja existe."
        });
      }

      throw error;

    } finally {
      client.release();
    }
  }

  if (url === "/api/login" && req.method === "POST") {
    const dados = await readJson(req);
    const username = String(dados.username || "").trim();
    const password = String(dados.password || "");
    const resultadoUser = await pool.query(
      `SELECT id, username, password_hash, is_admin
       FROM users
       WHERE LOWER(username) = LOWER($1)`,
      [username]
    );
    
    const user = resultadoUser.rows[0];
    if (!user || !checkPassword(password, user.password_hash)) {
      return sendJson(res, 401, { error: "Usuario ou senha invalidos." });
    }
    const resultadoScore = await pool.query(
      "SELECT scores_json FROM scores WHERE user_id = $1",
      [user.id]
    );
    
    const score = resultadoScore.rows[0];
    const token = crypto.randomBytes(32).toString("hex");

    const tokenHash = crypto
    .createHash("sha256")
    .update(token)
    .digest("hex");

    const expiracao = new Date(Date.now() + 7 * 24 * 60 * 60 * 1000);
    
    await pool.query(
      `INSERT INTO sessions (token_hash, user_id, expires_at)
       VALUES ($1, $2, $3)`,
      [tokenHash, user.id, expiracao]
    );
    definirCookieSessao(res, token);
    
    return sendJson(res, 200, {
      usuario: user.username,
      isAdmin: Boolean(user.is_admin),
      placares: score ? score.scores_json : {},
    });
  }
  
  if (url === "/api/me" && req.method === "GET") {
    const token = lerCookie(req, "om_session");

    if (!token || !/^[a-f0-9]{64}$/i.test(token)) {
      return sendJson(res, 401, {
        error: "Nenhuma sessao ativa."
      });
    }

    const tokenHash = crypto
      .createHash("sha256")
      .update(token)
      .digest("hex");

    const resultado = await pool.query(
      `SELECT
         users.username,
         users.is_admin,
         scores.scores_json
       FROM sessions
       JOIN users ON users.id = sessions.user_id
       LEFT JOIN scores ON scores.user_id = users.id
       WHERE sessions.token_hash = $1
       AND sessions.expires_at > CURRENT_TIMESTAMP`,
      [tokenHash]
    );

    const user = resultado.rows[0];

    if (!user) {
      return sendJson(res, 401, {
        error: "Sessao expirada. Entre novamente."
      });
    }

    return sendJson(res, 200, {
      usuario: user.username,
      isAdmin: Boolean(user.is_admin),
      placares: user.scores_json || {}
    });
  }

  if (url === "/api/logout" && req.method === "POST") {
  const token = lerCookie(req, "om_session");

  if (token && /^[a-f0-9]{64}$/i.test(token)) {
    const tokenHash = crypto
      .createHash("sha256")
      .update(token)
      .digest("hex");

    await pool.query(
      "DELETE FROM sessions WHERE token_hash = $1",
      [tokenHash]
    );
  }

  res.setHeader(
    "Set-Cookie",
    "om_session=; HttpOnly; Secure; SameSite=Lax; Path=/; Max-Age=0"
  );

  return sendJson(res, 200, {
    message: "Sessao encerrada."
  });
}

  const matchScores = url.match(/^\/api\/users\/([^/]+)\/scores$/);
  if (matchScores && req.method === "PUT") {
    const username = decodeURIComponent(matchScores[1]);
    const token = lerCookie(req, "om_session");
    
    if (!token || !/^[a-f0-9]{64}$/i.test(token)) {
      return sendJson(res, 401, {
        error: "Sessao expirada. Entre novamente."
      });
    }
    
    const tokenHash = crypto
      .createHash("sha256")
      .update(token)
      .digest("hex");
    
    const resultadoSessao = await pool.query(
      `SELECT user_id
       FROM sessions
       WHERE token_hash = $1
       AND expires_at > CURRENT_TIMESTAMP`,
      [tokenHash]
    );
    
    const sessao = resultadoSessao.rows[0];
    
    if (!sessao) {
      return sendJson(res, 401, {
        error: "Sessao expirada. Entre novamente."
      });
    }
    
    const dados = await readJson(req);
    const resultadoUser = await pool.query(
      "SELECT id FROM users WHERE LOWER(username) = LOWER($1)",
      [username]
    );
    
    const user = resultadoUser.rows[0];
    if (!user) return sendJson(res, 404, { error: "Usuario nao encontrado." });
    
    if (sessao.user_id !== user.id) {
      return sendJson(res, 403, {
        error: "Voce nao pode alterar este usuario."
      });
    }

    if (
      !dados ||
      typeof dados.placares !== "object" ||
      dados.placares === null ||
      Array.isArray(dados.placares)
    ) {
      return sendJson(res, 400, {
        error: "Formato de placares invalido."
      });
    }
    
    await pool.query(`
      INSERT INTO scores (user_id, scores_json, updated_at)
      VALUES ($1, $2, CURRENT_TIMESTAMP)
      ON CONFLICT(user_id) DO UPDATE SET
        scores_json = EXCLUDED.scores_json,
        updated_at = CURRENT_TIMESTAMP
    `, [user.id, JSON.stringify(dados.placares)]);
    return sendJson(res, 200, { ok: true });
  }

  return false;
}

const tipos = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".png": "image/png",
  ".svg": "image/svg+xml",
};

const arquivosPublicos = new Set([
  "index.html",
  "app.js",
  "audio.js",
  "exercicios.js",
  "style.css",
]);

async function iniciarServidor() {
  try {
    await criarTabelas();

    console.log("Tabelas criadas com sucesso!");

    http.createServer(async (req, res) => {
      const url = req.url.split("?")[0];
      if (url.startsWith("/api/")) {
        try {
          const handled = await handleApi(req, res, url);
          if (handled !== false) return;
        } catch (error) {
          console.error(error);
          if (!res.headersSent) sendJson(res, 500, { error: "Erro interno do servidor." });
          return;
        }
      }
      let caminhoDecodificado;
      
      try {
        caminhoDecodificado = decodeURIComponent(url);
      } catch {
        res.writeHead(400);
        return res.end("URL invalida");
      }
      
      const nomeArquivo = caminhoDecodificado === "/"
        ? "index.html"
        : caminhoDecodificado.replace(/^\/+/, "");
      
      if (!arquivosPublicos.has(nomeArquivo)) {
        res.writeHead(404);
        return res.end("Arquivo nao encontrado");
      }
      
      const arquivo = path.join(__dirname, nomeArquivo);
  
      fs.readFile(arquivo, (erro, dados) => {
        if (erro) {
          res.writeHead(404);
          return res.end("Arquivo não encontrado");
        }
        res.writeHead(200, {
          "Content-Type": tipos[path.extname(arquivo)] || "application/octet-stream",
        });
        res.end(dados);
      });
    }).listen(process.env.PORT || 8080, () => {
      console.log("Servidor iniciado!");
    });

    } catch (error) {
    console.error(error);
  
    if (!res.headersSent) {
      const status = error.statusCode || (error instanceof SyntaxError ? 400 : 500);
  
      const mensagem = status === 400
        ? "JSON invalido."
        : status === 413
          ? "Corpo da requisicao excede o limite."
          : "Erro interno do servidor.";
      sendJson(res, status, { error: mensagem });
    }
  
    return;
  }
  
iniciarServidor();
