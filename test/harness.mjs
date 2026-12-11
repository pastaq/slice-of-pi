import http from "node:http";
// shared test helpers, only what every copy already agreed on
// the per-suite mock llama.cpp servers stay in their own files, they answer different endpoints and
// track different state, so unifying them would hide real differences rather than remove duplication
export const sleep = (ms) => new Promise((resolveP) => setTimeout(resolveP, ms));

// a peer session that announces on a fixed port, rec is read per request so a test can move the claim
export function foreignAnnounce(port, rec) {
  return new Promise((resolveP) => {
    const srv = http.createServer((req, res) => {
      if (req.url === "/lease") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify(rec()));
      } else res.writeHead(404).end();
    });
    srv.listen(port, "127.0.0.1", () => resolveP(srv));
  });
}


// one seam for reading this session's own announce record, so a wire change is one test edit
export const leaseUrl = (port) => `http://127.0.0.1:${port}/lease`;
export async function readLease(port) {
  return await (await fetch(leaseUrl(port))).json();
}
