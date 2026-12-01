const scan = document.querySelector("#native-scan");
if (typeof window.AndroidScanner?.open === "function") {
    scan.hidden = false;
    scan.addEventListener("click", () => window.AndroidScanner.open());
}
