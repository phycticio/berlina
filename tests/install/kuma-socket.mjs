// Opens Kuma's Socket.IO connection through Caddy with a Berlina session cookie and prints what Kuma says first:
// "autoLogin" means Berlina's login was enough (Kuma's own is off); "loginRequired" would be a second login.
//   node kuma-socket.mjs wss://status.example.test COOKIE      (NODE_EXTRA_CA_CERTS for Berlina's own authority)
const [url, cookie] = process.argv.slice(2);
const ws = new WebSocket(`${url}/socket.io/?EIO=4&transport=websocket`, { headers: { cookie } });
setTimeout(() => { console.log('timeout'); process.exit(1); }, 20000);
ws.onerror = (e) => { console.log(`error ${e.message ?? ''}`); process.exit(1); };
ws.onmessage = ({ data }) => {
  if (data[0] === '0') ws.send('40');
  else if (data.startsWith('42')) {
    const [name] = JSON.parse(data.slice(2));
    if (name === 'autoLogin' || name === 'loginRequired') { console.log(name); process.exit(0); }
  }
};
