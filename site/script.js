document.querySelectorAll("button[data-copy]").forEach((button) => { button.hidden = false; });

document.addEventListener("click", async (event) => {
  const button = event.target.closest("button[data-copy]");
  if (!button) return;
  const text = document.getElementById(button.dataset.copy)?.textContent;
  const status = document.getElementById("copy-status");
  if (!text) return;
  try {
    await navigator.clipboard.writeText(text);
    status.textContent = "Command copied.";
    button.textContent = "Copied";
    setTimeout(() => { button.textContent = "Copy command"; }, 2500);
  } catch {
    status.textContent = "Copy unavailable. Select the command text and copy it.";
    button.textContent = "Select text to copy";
  }
});
