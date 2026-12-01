const qr = document.querySelector("#qr");
const statusLabel = document.querySelector("#status");
const refresh = document.querySelector("#refresh");
const { requests, home } = statusLabel.dataset;
let timeout;

async function check(id) {
    refresh.disabled = true;
    try {
        const response = await fetch(`${requests}/${id}`);
        if (response.status === 404) {
            statusLabel.textContent = "二维码已失效，请重新生成。";
            qr.hidden = true;
        } else {
            if (!response.ok) throw new Error("Status check failed");
            const { state } = await response.json();
            if (state === "pending") {
                timeout = setTimeout(() => check(id), 1000);
                refresh.disabled = false;
                return;
            }
            qr.hidden = true;
            if (state === "approved") {
                const result = await fetch(`${requests}/${id}/complete`, { method: "POST" });
                if (result.ok) {
                    location.assign(home);
                    return;
                }
            }
            statusLabel.textContent = "二维码已失效，请重新生成。";
        }
    } catch {
        statusLabel.textContent = "连接失败，请重新生成二维码。";
    }
    refresh.disabled = false;
}

async function start() {
    clearTimeout(timeout);
    refresh.disabled = true;
    qr.hidden = true;
    statusLabel.textContent = "正在生成二维码…";
    try {
        const response = await fetch(requests, { method: "POST" });
        if (!response.ok) throw new Error("Creation failed");
        const { id } = await response.json();
        qr.src = `${requests}/${id}/image`;
        qr.hidden = false;
        statusLabel.textContent = "等待手机扫码并确认…";
        timeout = setTimeout(() => check(id), 1000);
    } catch {
        statusLabel.textContent = "生成失败，请重试。";
    } finally {
        refresh.disabled = false;
    }
}

refresh.addEventListener("click", start);
start();
