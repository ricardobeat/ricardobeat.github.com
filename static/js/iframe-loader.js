(function () {
	if (customElements.get("iframe-loader")) return;

	class IframeLoader extends HTMLElement {
		connectedCallback() {
			if (this._init) return;
			this._init = true;

			var w = parseFloat(this.getAttribute("width"));
			var h = parseFloat(this.getAttribute("height"));
			if (w > 0 && !this.style.maxWidth) {
				this.style.maxWidth = w + "px";
			}

			var fallbackVideo = this.querySelector("video");
			var fallbackImg = this.querySelector("img");
			var videoSource = fallbackVideo && fallbackVideo.querySelector("source");
			this._videoSrc =
				this.getAttribute("video") ||
				(fallbackVideo && (fallbackVideo.getAttribute("src") || (videoSource && videoSource.getAttribute("src")))) ||
				"";
			this._poster =
				this.getAttribute("poster") ||
				(fallbackVideo && fallbackVideo.getAttribute("poster")) ||
				(fallbackImg && fallbackImg.getAttribute("src")) ||
				"";

			var frame = document.createElement("div");
			frame.className = "iframe-loader-frame";
			if (w > 0 && h > 0) frame.style.aspectRatio = w + " / " + h;

			var media = document.createElement("div");
			media.className = "iframe-loader-media";
			var img = fallbackImg;
			if (!img && this._poster) {
				img = document.createElement("img");
				img.src = this._poster;
				img.alt = this.getAttribute("title") || "";
			}
			if (img) {
				media.appendChild(img);
				var syncRatio = function () {
					if (img.naturalWidth > 0 && img.naturalHeight > 0) {
						frame.style.aspectRatio = img.naturalWidth + " / " + img.naturalHeight;
					}
				};
				if (img.complete) syncRatio();
				img.addEventListener("load", syncRatio, { once: true });
			}
			if (fallbackVideo) fallbackVideo.remove();
			frame.appendChild(media);
			this._media = media;

			var title = this.getAttribute("title") || "demo";
			var overlay = document.createElement("div");
			overlay.className = "iframe-loader-overlay";

			var actions = document.createElement("div");
			actions.className = "iframe-loader-actions";

			if (this.getAttribute("src")) {
				var label = this.getAttribute("label") || "webgpu";
				var interactiveBtn = document.createElement("button");
				interactiveBtn.type = "button";
				interactiveBtn.className = "iframe-loader-btn";
				interactiveBtn.dataset.mode = "iframe";
				interactiveBtn.setAttribute("aria-label", "Load " + label + " " + title);
				interactiveBtn.setAttribute("aria-pressed", "false");
				interactiveBtn.textContent = label;
				interactiveBtn.addEventListener("click", () => this.loadIframe());
				actions.appendChild(interactiveBtn);
			}

			if (this._videoSrc) {
				var videoBtn = document.createElement("button");
				videoBtn.type = "button";
				videoBtn.className = "iframe-loader-btn";
				videoBtn.dataset.mode = "video";
				videoBtn.setAttribute("aria-label", "Play video of " + title);
				videoBtn.setAttribute("aria-pressed", "false");
				videoBtn.textContent = "video";
				videoBtn.addEventListener("click", () => this.loadVideo());
				actions.appendChild(videoBtn);
			}

			this._actions = actions;
			overlay.appendChild(actions);
			this.replaceChildren(overlay, frame);
		}

		_setMode(mode) {
			this.setAttribute("data-loaded", mode);
			this._actions.querySelectorAll(".iframe-loader-btn").forEach(function (b) {
				b.setAttribute("aria-pressed", b.dataset.mode === mode ? "true" : "false");
			});
		}

		loadIframe() {
			if (this.getAttribute("data-loaded") === "iframe") return;
			var src = this.getAttribute("src");
			if (!src) return;

			var iframe = document.createElement("iframe");
			iframe.src = src;
			iframe.title = this.getAttribute("title") || "";
			var allow = this.getAttribute("allow");
			if (allow) iframe.setAttribute("allow", allow);
			iframe.allowFullscreen = true;
			iframe.tabIndex = 0;

			function focusFrame() {
				iframe.focus({ preventScroll: true });
			}
			iframe.addEventListener("load", focusFrame);
			iframe.addEventListener("pointerenter", focusFrame);
			iframe.addEventListener("pointerdown", focusFrame);

			this._setMode("iframe");
			this._media.replaceChildren(iframe);
			focusFrame();
		}

		loadVideo() {
			if (this.getAttribute("data-loaded") === "video") return;
			if (!this._videoSrc) return;

			var video = document.createElement("video");
			video.src = this._videoSrc;
			video.controls = true;
			video.autoplay = true;
			video.loop = true;
			video.playsInline = true;
			if (this._poster) video.poster = this._poster;

			this._setMode("video");
			this._media.replaceChildren(video);
		}
	}

	customElements.define("iframe-loader", IframeLoader);
})();
