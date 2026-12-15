/** Browser autosave for schema-driven Content forms. */

export const EDITOR_SCRIPT = `
(() => {
  const form = document.getElementById("content-editor");
  if (!form) return;

  const csrf = __CSRF__;
  const status = document.getElementById("draft-status");
  const live = document.getElementById("workbench-status");
  const summary = document.getElementById("validation-summary");
  const preview = document.getElementById("preview-frame");
  const conflictDialog = document.getElementById("draft-conflict-dialog");
  const unsavedContent = document.getElementById("unsaved-content");
  let expectedDraftVersion = Number(form.dataset.draftVersion);
  let timer = null;
  let saving = false;
  let queued = false;
  let dirty = false;
  let conflicted = false;
  let uploading = false;
  let publishKey = null;

  const value = (name) => form.elements.namedItem(name)?.value ?? "";
  const optional = (name) => value(name).trim() || null;
  const media = (name) => {
    const mediaAssetId = value(name + ".mediaAssetId");
    return mediaAssetId
      ? { mediaAssetId, alt: value(name + ".alt") }
      : null;
  };
  const seo = () => ({
    title: optional("seo.title"),
    description: optional("seo.description"),
    sharingImage: media("seo.sharingImage"),
  });

  function socialLinks() {
    return Array.from(form.querySelectorAll(".social-link-row"))
      .map((row, index) => {
        const labelInput = row.querySelector("[data-social-label]");
        const urlInput = row.querySelector("[data-social-url]");
        const labelFinding = row.querySelector("[data-social-label-finding]");
        const urlFinding = row.querySelector("[data-social-url-finding]");
        const label = labelInput.value;
        const url = urlInput.value;
        labelInput.dataset.field = "socialLinks[" + index + "].label";
        urlInput.dataset.field = "socialLinks[" + index + "].url";
        labelFinding.dataset.findingFor = "socialLinks[" + index + "].label";
        urlFinding.dataset.findingFor = "socialLinks[" + index + "].url";
        labelFinding.id = "finding-social-label-" + index;
        urlFinding.id = "finding-social-url-" + index;
        labelInput.setAttribute("aria-describedby", labelFinding.id);
        urlInput.setAttribute("aria-describedby", urlFinding.id);
        return { label, url };
      })
      .filter((link) => link.label.trim() || link.url.trim());
  }

  function gallery() {
    return Array.from(form.querySelectorAll("[data-gallery-row]"))
      .filter((row) => row.querySelector("[data-gallery-asset]").value)
      .map((row, index) => {
        const asset = row.querySelector("[data-gallery-asset]");
        const alt = row.querySelector("[data-gallery-alt]");
        const assetFinding = row.querySelector("[data-gallery-asset-finding]");
        const altFinding = row.querySelector("[data-gallery-alt-finding]");
        const prefix = "gallery[" + index + "]";
        asset.name = prefix + ".mediaAssetId";
        asset.dataset.field = prefix + ".mediaAssetId";
        alt.name = prefix + ".alt";
        alt.dataset.field = prefix + ".alt";
        assetFinding.id = "finding-gallery-asset-" + index;
        assetFinding.dataset.findingFor = prefix + ".mediaAssetId";
        altFinding.id = "finding-gallery-alt-" + index;
        altFinding.dataset.findingFor = prefix + ".alt";
        asset.setAttribute("aria-describedby", assetFinding.id);
        alt.setAttribute("aria-describedby", altFinding.id);
        return { mediaAssetId: asset.value, alt: alt.value };
      });
  }

  function technologies() {
    return Array.from(form.querySelectorAll("[data-technology-row]"))
      .map((row, index) => {
        const input = row.querySelector("[data-technology]");
        const finding = row.querySelector("[data-technology-finding]");
        const field = "technologies[" + index + "]";
        input.name = field;
        input.dataset.field = field;
        finding.id = "finding-technology-" + index;
        finding.dataset.findingFor = field;
        input.setAttribute("aria-describedby", finding.id);
        return input.value;
      })
      .filter((technology) => technology.trim());
  }

  function attributes() {
    switch (form.dataset.contentType) {
      case "project":
        return {
          slug: value("slug"),
          displayOrder: value("displayOrder") === "" ? null : Number(value("displayOrder")),
        };
      case "blog_post":
        return { slug: value("slug"), publishedAt: optional("publishedAt") };
      default:
        return undefined;
    }
  }

  function formData() {
    switch (form.dataset.contentType) {
      case "home":
        return {
          displayName: value("displayName"),
          email: value("email"),
          githubUsername: value("githubUsername"),
          professionalTitle: value("professionalTitle"),
          introMarkdown: value("introMarkdown"),
          bioMarkdown: value("bioMarkdown"),
          portrait: media("portrait"),
          seo: seo(),
        };
      case "about":
        return {
          introMarkdown: value("introMarkdown"),
          hobbiesMarkdown: value("hobbiesMarkdown"),
          socialLinks: socialLinks(),
          featuredTitle: value("featuredTitle"),
          featuredBodyMarkdown: value("featuredBodyMarkdown"),
          seo: seo(),
        };
      case "branding":
        return {
          logo: media("logo"),
          defaultSharingImage: media("defaultSharingImage"),
        };
      case "project":
        return {
          title: value("title"),
          summary: value("summary"),
          technologies: technologies(),
          card: media("card"),
          gallery: gallery(),
          videoUrl: optional("videoUrl"),
          bodyMarkdown: value("bodyMarkdown"),
          seo: seo(),
        };
      case "blog_post":
        return {
          title: value("title"),
          excerpt: value("excerpt"),
          bodyMarkdown: value("bodyMarkdown"),
          sharingImage: media("sharingImage"),
          seo: seo(),
        };
      default:
        throw new Error("Unsupported Content type");
    }
  }

  function setStatus(text, announcement = text) {
    status.textContent = text;
    live.textContent = "";
    requestAnimationFrame(() => {
      live.textContent = announcement;
    });
  }

  function showConflict(message) {
    conflicted = true;
    unsavedContent.value = JSON.stringify(
      {
        contentType: form.dataset.contentType,
        data: formData(),
        attributes: attributes(),
      },
      null,
      2
    );
    setStatus("Conflict — reload required", message);
    if (!conflictDialog.open) conflictDialog.showModal();
  }

  const messages = {
    required: "Required before publication.",
    too_long: "Too long.",
    too_short: "Too short.",
    control_characters: "Contains unsupported control characters.",
    invalid_email: "Enter a valid email address.",
    invalid_url: "Enter a valid HTTPS address.",
    malformed_url: "Enter a complete HTTPS address.",
    insecure_url: "Only HTTPS addresses are allowed.",
    unsafe_url: "This address is not allowed.",
    malformed_slug: "Use lowercase letters, numbers, and single hyphens.",
    reserved_slug: "This address is reserved.",
    duplicate_slug: "This address is already in use.",
    historical_route_reserved: "This former address belongs to another Content item.",
    invalid_display_order: "Enter a whole number of zero or greater.",
    invalid_date: "Enter a real date in YYYY-MM-DD form.",
    future_publication_date: "Future publication dates are not scheduled.",
    unknown_field: "Unknown field.",
    media_unavailable: "Choose an available Media asset.",
    unsupported_video_reference: "Use a /public MP4 or WebM path, or a Cloudinary video URL.",
    alt_text_required: "Describe the image before publication.",
    raw_html_not_allowed: "Raw HTML is not allowed.",
    markdown_not_allowed: "This Markdown construct is not allowed.",
    expected_object: "This value has the wrong shape.",
    expected_array: "This value must be a list.",
    too_many: "Remove one or more entries.",
    longer_than_recommended: "Longer than recommended.",
    outside_recommended_length: "Outside recommended length.",
  };

  function clearFindings() {
    summary.innerHTML = "";
    summary.hidden = true;
    form.querySelectorAll("[data-field]").forEach((field) => {
      field.removeAttribute("aria-invalid");
    });
    form.querySelectorAll("[data-finding-for]").forEach((message) => {
      message.textContent = "";
      message.hidden = true;
    });
  }

  function showFindings(findings) {
    clearFindings();
    if (!findings?.length) return;
    const unplaced = [];

    findings.forEach((finding) => {
      let field = form.querySelector(
        '[data-field="' + CSS.escape(finding.field) + '"]'
      );
      if (!field) {
        field = form.querySelector(
          '[data-field^="' + CSS.escape(finding.field + ".") + '"]'
        );
      }
      const message = form.querySelector(
        '[data-finding-for="' + CSS.escape(finding.field) + '"]'
      );
      const text = messages[finding.code] || finding.code.replaceAll("_", " ");
      if (field && message) {
        if (finding.severity === "error") field.setAttribute("aria-invalid", "true");
        message.textContent = text;
        message.hidden = false;
      } else {
        unplaced.push(text);
      }
    });

    if (unplaced.length) {
      summary.innerHTML =
        "<strong>Check this draft</strong><ul>" +
        unplaced.map((message) => "<li>" + message + "</li>").join("") +
        "</ul>";
      summary.hidden = false;
    }
  }

  function refreshPreview(outcome) {
    if (!outcome || outcome.status === "rejected") return false;
    if (!preview) {
      window.location.reload();
      return true;
    }
    const url = new URL(preview.src);
    url.searchParams.set("draft", Date.now().toString());
    preview.src = url.toString();
    const generation = outcome.generation;
    const label = document.getElementById("preview-generation");
    if (label && generation) label.textContent = "ready · " + generation.slice(0, 8);
    return true;
  }

  async function save() {
    if (saving || conflicted) {
      queued = true;
      return;
    }
    saving = true;
    queued = false;
    setStatus("Saving", "Saving Content draft");

    try {
      const response = await fetch(
        "/admin/api/content/" + encodeURIComponent(form.dataset.contentId),
        {
          method: "PUT",
          credentials: "same-origin",
          headers: {
            "Content-Type": "application/json",
            "X-CSRF-Token": csrf,
          },
          body: JSON.stringify({
            data: formData(),
            attributes: attributes(),
            expectedDraftVersion,
          }),
        }
      );
      const body = await response.json();

      if (response.status === 409) {
        showFindings([]);
        showConflict("Content draft changed elsewhere. Reload before saving again.");
        return;
      }
      if (response.status === 422) {
        dirty = true;
        showFindings(body.findings);
        setStatus("Needs attention", "Draft has validation errors");
        return;
      }
      if (!response.ok) {
        conflicted = true;
        setStatus("Save refused — reload required", "Draft save was refused");
        return;
      }

      expectedDraftVersion = body.draft.draftVersion;
      form.dataset.updatedAt = body.draft.updatedAt;
      form.dataset.draftVersion = String(body.draft.draftVersion);
      dirty = false;
      showFindings(body.draft.publishFindings);
      const slugChanged =
        body.draft.slug !== null && body.draft.slug !== form.dataset.slug;
      const orderingChanged =
        (form.dataset.contentType === "project" &&
          String(body.draft.displayOrder ?? "") !== form.dataset.displayOrder) ||
        (form.dataset.contentType === "blog_post" &&
          (body.draft.publishedAt ?? "") !== form.dataset.publishedAt);
      if (slugChanged || orderingChanged) {
        const workspaceUrl = new URL(window.location.href);
        workspaceUrl.searchParams.set("content", form.dataset.contentId);
        if (orderingChanged) {
          workspaceUrl.searchParams.set(
            "preview",
            form.dataset.contentType === "project" ? "/projects" : "/blog"
          );
        } else {
          workspaceUrl.searchParams.delete("preview");
        }
        window.location.assign(workspaceUrl.toString());
        return;
      }
      const issueCount = body.draft.publishFindings.length;
      const previewUpdated = refreshPreview(body.preview);
      const details = [];
      if (issueCount) {
        details.push(
          issueCount + " publication issue" + (issueCount === 1 ? "" : "s")
        );
      }
      if (body.preview?.status === "rejected") {
        details.push("preview unavailable for this draft");
      }
      const suffix = details.length ? " · " + details.join(" · ") : "";
      setStatus("Saved" + suffix, previewUpdated ? "Draft saved and preview updated" : "Draft saved");
    } catch {
      dirty = true;
      setStatus("Save failed — retrying", "Draft save failed; retrying");
      window.setTimeout(save, 2000);
    } finally {
      saving = false;
      if (queued && !conflicted) save();
    }
  }

  function schedule() {
    if (conflicted) return;
    dirty = true;
    setStatus("Unsaved changes", "Content draft changed");
    window.clearTimeout(timer);
    timer = window.setTimeout(save, 650);
  }

  form.addEventListener("input", (event) => {
    if (event.target.matches("[data-technology-search]")) return;
    schedule();
  });
  form.addEventListener("change", schedule);
  form.addEventListener("submit", (event) => {
    event.preventDefault();
    window.clearTimeout(timer);
    save();
  });

  const changeUrlDialog = document.getElementById("change-url-dialog");
  const changeUrlValue = document.getElementById("change-url-value");
  form.querySelector("[data-change-url]")?.addEventListener("click", () => {
    changeUrlValue.value = value("slug");
    changeUrlDialog.showModal();
    changeUrlValue.focus();
    changeUrlValue.select();
  });
  document.getElementById("confirm-change-url")?.addEventListener("click", () => {
    const slug = form.elements.namedItem("slug");
    slug.readOnly = false;
    slug.value = changeUrlValue.value;
    changeUrlDialog.close();
    setStatus(
      "URL change pending",
      "New route added to the Content draft; it remains private until publication"
    );
    slug.dispatchEvent(new Event("input", { bubbles: true }));
    slug.focus();
  });

  document.getElementById("copy-unsaved-content")?.addEventListener("click", async () => {
    try {
      await navigator.clipboard.writeText(unsavedContent.value);
      setStatus("Unsaved text copied", "Unsaved Content draft values copied");
    } catch {
      unsavedContent.focus();
      unsavedContent.select();
      setStatus("Select and copy the text", "Clipboard access was unavailable");
    }
  });
  document.getElementById("reload-latest-draft")?.addEventListener("click", () => {
    dirty = false;
    window.location.reload();
  });

  form.addEventListener("click", async (event) => {
    const removeButton = event.target.closest("[data-media-remove-button]");
    if (removeButton) {
      if (uploading) return;
      const select = form.elements.namedItem(removeButton.dataset.mediaTarget);
      const upload = removeButton.closest("[data-media-upload]");
      const uploadStatus = upload.querySelector("[data-media-upload-status]");
      const id = select?.value ?? "";
      if (!id) {
        uploadStatus.textContent = "Choose an image first.";
        select?.focus();
        return;
      }

      uploading = true;
      removeButton.disabled = true;
      uploadStatus.textContent = "Removing…";
      setStatus("Removing image", "Removing image from the library");
      try {
        const response = await fetch(
          "/admin/api/media/" + encodeURIComponent(id) + "/remove",
          {
            method: "POST",
            credentials: "same-origin",
            headers: { "X-CSRF-Token": csrf },
          }
        );
        const result = await response.json();
        if (result.error === "media_referenced") {
          uploadStatus.textContent =
            "That image is still used by a draft or the current publication.";
          setStatus("Image still in use", uploadStatus.textContent);
          return;
        }
        if (!response.ok) {
          uploadStatus.textContent = "Could not remove that image.";
          setStatus("Remove failed", uploadStatus.textContent);
          return;
        }

        form.querySelectorAll("select").forEach((node) => {
          Array.from(node.options).forEach((option) => {
            if (option.value === id) option.remove();
          });
          if (node.value === id) node.value = "";
        });
        uploadStatus.textContent = "Removed from the library. Saving draft…";
        setStatus(
          "Image removed · saving",
          "Image removed from the library; saving draft"
        );
        schedule();
      } catch {
        uploadStatus.textContent =
          "Could not remove that image. Check the connection and try again.";
        setStatus("Remove failed", uploadStatus.textContent);
      } finally {
        uploading = false;
        removeButton.disabled = false;
      }
      return;
    }

    const button = event.target.closest("[data-media-upload-button]");
    if (!button || uploading) return;
    const upload = button.closest("[data-media-upload]");
    const fileInput = upload.querySelector("[data-media-file]");
    const uploadStatus = upload.querySelector("[data-media-upload-status]");
    const file = fileInput.files?.[0];
    if (!file) {
      uploadStatus.textContent = "Choose an image first.";
      fileInput.focus();
      return;
    }

    uploading = true;
    button.disabled = true;
    uploadStatus.textContent = "Uploading…";
    setStatus("Uploading image", "Uploading image");
    const body = new FormData();
    body.append("file", file);

    try {
      const response = await fetch("/admin/api/media", {
        method: "POST",
        credentials: "same-origin",
        headers: { "X-CSRF-Token": csrf },
        body,
      });
      const result = await response.json();
      if (!response.ok) {
        uploadStatus.textContent =
          result.error === "file_too_large"
            ? "That image is too large."
            : result.error === "unsupported_image_format" ||
                result.error === "content_type_mismatch"
              ? "Choose a valid JPEG, PNG, or WebP image."
              : "Upload failed. Try again.";
        setStatus("Upload failed", uploadStatus.textContent);
        return;
      }

      const assetLabel = result.originalFilename || "New image";
      form.querySelectorAll('select[name$=".mediaAssetId"]').forEach((select) => {
        if (!Array.from(select.options).some((option) => option.value === result.id)) {
          select.add(new Option(assetLabel, result.id));
        }
      });
      if (button.hasAttribute("data-gallery-upload-button")) {
        const template = document.getElementById("gallery-image-template");
        const galleryList = document.getElementById("project-gallery");
        galleryList.append(template.content.cloneNode(true));
        const row = galleryList.lastElementChild;
        const select = row.querySelector("[data-gallery-asset]");
        if (!Array.from(select.options).some((option) => option.value === result.id)) {
          select.add(new Option(assetLabel, result.id));
        }
        select.value = result.id;
        row.querySelector("[data-gallery-alt]").focus();
        schedule();
      } else {
        const target = form.elements.namedItem(button.dataset.mediaTarget);
        if (!target) return;
        target.value = result.id;
        target.dispatchEvent(new Event("change", { bubbles: true }));
      }
      fileInput.value = "";
      uploadStatus.textContent = "Uploaded and selected. Saving draft…";
      setStatus("Image uploaded · saving", "Image uploaded and selected; saving draft");
    } catch {
      uploadStatus.textContent = "Upload failed. Check the connection and try again.";
      setStatus("Upload failed", uploadStatus.textContent);
    } finally {
      uploading = false;
      button.disabled = false;
    }
  });

  document.getElementById("publish-content")?.addEventListener("click", async (event) => {
    if (dirty || saving || uploading) {
      setStatus("Save before publishing", "Save the current draft before publishing");
      if (dirty && !saving) save();
      return;
    }
    const button = event.currentTarget;
    button.disabled = true;
    publishKey ||= crypto.randomUUID();
    setStatus("Publishing", "Publishing draft");
    try {
      const response = await fetch(
        "/admin/api/content/" + encodeURIComponent(form.dataset.contentId) + "/publish",
        {
          method: "POST",
          credentials: "same-origin",
          headers: { "Content-Type": "application/json", "X-CSRF-Token": csrf },
          body: JSON.stringify({
            expectedDraftVersion,
            idempotencyKey: publishKey,
          }),
        }
      );
      const result = await response.json();
      if (response.ok) {
        publishKey = null;
        dirty = false;
        setStatus("Published", "Published revision created");
        window.location.reload();
        return;
      }
      if (response.status < 500) publishKey = null;
      if (response.status === 422) {
        showFindings(result.findings);
        setStatus("Cannot publish yet", "Fix the publication requirements first");
      } else if (result.error === "no_changes_to_publish") {
        setStatus("Already published", "There are no new changes to publish");
      } else if (result.error === "publication_disabled_until_sealed") {
        setStatus("Publishing locked", "Publishing unlocks after database cutover");
      } else if (response.status === 409) {
        showConflict("Content draft changed elsewhere. Reload before publishing.");
      } else {
        setStatus("Publish failed — retry available", "Publication failed; retry with the same request");
      }
    } catch {
      setStatus("Publish interrupted — retry available", "Publication response was interrupted; retry is safe");
    } finally {
      button.disabled = false;
    }
  });

  const historyDialog = document.getElementById("publication-history");
  const historyList = document.getElementById("publication-history-list");
  document.getElementById("view-history")?.addEventListener("click", async () => {
    historyList.replaceChildren();
    const loading = document.createElement("p");
    loading.textContent = "Loading history…";
    historyList.append(loading);
    historyDialog.showModal();
    try {
      const response = await fetch(
        "/admin/api/content/" + encodeURIComponent(form.dataset.contentId) + "/history",
        { credentials: "same-origin" }
      );
      const result = await response.json();
      historyList.replaceChildren();
      if (!response.ok || !result.revisions?.length) {
        const empty = document.createElement("p");
        empty.textContent = response.ok ? "No published revisions yet." : "History could not be loaded.";
        historyList.append(empty);
        return;
      }
      const list = document.createElement("ol");
      result.revisions.forEach((revision) => {
        const item = document.createElement("li");
        const details = document.createElement("span");
        details.textContent =
          "Revision " + revision.revisionNumber + " · " +
          new Date(revision.publishedAt).toLocaleString() +
          (revision.note ? " · " + revision.note : "");
        const restore = document.createElement("button");
        restore.type = "button";
        restore.textContent = "Restore to draft";
        restore.dataset.restoreRevision = revision.id;
        item.append(details, restore);
        list.append(item);
      });
      historyList.append(list);
    } catch {
      historyList.textContent = "History could not be loaded.";
    }
  });
  historyList?.addEventListener("click", async (event) => {
    const button = event.target.closest("[data-restore-revision]");
    if (!button) return;
    button.disabled = true;
    try {
      const response = await fetch(
        "/admin/api/content/" + encodeURIComponent(form.dataset.contentId) + "/restore",
        {
          method: "POST",
          credentials: "same-origin",
          headers: { "Content-Type": "application/json", "X-CSRF-Token": csrf },
          body: JSON.stringify({
            revisionId: button.dataset.restoreRevision,
            expectedDraftVersion,
          }),
        }
      );
      if (response.ok) {
        dirty = false;
        window.location.reload();
        return;
      }
      if (response.status === 409) {
        showConflict("Content draft changed elsewhere. Reload before restoring.");
      } else {
        setStatus("Restore refused — reload required", "Revision restore was refused");
      }
    } catch {
      setStatus("Restore failed", "Revision restore failed");
    } finally {
      button.disabled = false;
    }
  });

  const links = document.getElementById("social-links");
  document.getElementById("add-social-link")?.addEventListener("click", () => {
    const template = document.getElementById("social-link-template");
    links.append(template.content.cloneNode(true));
    links.lastElementChild.querySelector("input").focus();
    schedule();
  });
  links?.addEventListener("click", (event) => {
    const action = event.target.closest("[data-social-action]");
    if (!action) return;
    const row = action.closest(".social-link-row");
    if (action.dataset.socialAction === "remove") {
      row.remove();
    } else if (action.dataset.socialAction === "up") {
      const previous = row.previousElementSibling;
      if (previous) row.parentElement.insertBefore(row, previous);
    } else if (action.dataset.socialAction === "down") {
      const next = row.nextElementSibling;
      if (next) row.parentElement.insertBefore(next, row);
    }
    schedule();
  });

  const galleryList = document.getElementById("project-gallery");
  document.getElementById("add-gallery-image")?.addEventListener("click", () => {
    const template = document.getElementById("gallery-image-template");
    galleryList.append(template.content.cloneNode(true));
    galleryList.lastElementChild.querySelector("[data-gallery-asset]").focus();
    schedule();
  });
  galleryList?.addEventListener("click", (event) => {
    const action = event.target.closest("[data-gallery-action]");
    if (!action) return;
    const row = action.closest("[data-gallery-row]");
    if (action.dataset.galleryAction === "remove") {
      row.remove();
    } else if (action.dataset.galleryAction === "up") {
      const previous = row.previousElementSibling;
      if (previous) row.parentElement.insertBefore(row, previous);
    } else if (action.dataset.galleryAction === "down") {
      const next = row.nextElementSibling;
      if (next) row.parentElement.insertBefore(next, row);
    }
    schedule();
  });

  const technologyList = document.getElementById("technologies");
  const technologySearch = document.querySelector("[data-technology-search]");
  const technologyOptions = Array.from(
    document.querySelectorAll("[data-technology-option]")
  );
  const technologyCount = document.querySelector("[data-technology-count]");
  const technologyEmpty = document.querySelector("[data-technology-empty]");

  function normalizedTechnology(value) {
    return value.trim().toLocaleLowerCase();
  }

  function technologyRows() {
    return Array.from(technologyList?.querySelectorAll("[data-technology-row]") || []);
  }

  function syncTechnologyPicker() {
    const selected = new Set(
      technologyRows()
        .map((row) => normalizedTechnology(row.querySelector("[data-technology]").value))
        .filter(Boolean)
    );
    technologyOptions.forEach((option) => {
      option.setAttribute(
        "aria-pressed",
        String(selected.has(normalizedTechnology(option.dataset.technologyOption)))
      );
    });
    if (technologyCount) technologyCount.textContent = selected.size + " / 20";
  }

  function appendTechnology(value = "") {
    if (!technologyList || technologyRows().length >= 20) {
      setStatus("Maximum 20 technologies", "Remove a technology before adding another");
      return null;
    }
    const template = document.getElementById("technology-template");
    technologyList.append(template.content.cloneNode(true));
    const input = technologyList.lastElementChild.querySelector("[data-technology]");
    input.value = value;
    syncTechnologyPicker();
    schedule();
    return input;
  }

  document.getElementById("add-technology")?.addEventListener("click", () => {
    appendTechnology()?.focus();
  });
  technologySearch?.addEventListener("input", () => {
    const query = normalizedTechnology(technologySearch.value);
    let visible = 0;
    technologyOptions.forEach((option) => {
      const matches = option.dataset.technologySearchValue.includes(query);
      option.hidden = !matches;
      if (matches) visible += 1;
    });
    technologyEmpty.hidden = visible !== 0;
  });
  document.getElementById("technology-options")?.addEventListener("click", (event) => {
    const option = event.target.closest("[data-technology-option]");
    if (!option) return;
    const label = option.dataset.technologyOption;
    const existing = technologyRows().find(
      (row) => normalizedTechnology(row.querySelector("[data-technology]").value) === normalizedTechnology(label)
    );
    if (existing) {
      existing.remove();
      syncTechnologyPicker();
      schedule();
      return;
    }
    appendTechnology(label);
  });
  technologyList?.addEventListener("input", syncTechnologyPicker);
  technologyList?.addEventListener("click", (event) => {
    const action = event.target.closest("[data-technology-action]");
    if (!action) return;
    const row = action.closest("[data-technology-row]");
    if (action.dataset.technologyAction === "remove") {
      row.remove();
    } else if (action.dataset.technologyAction === "up") {
      const previous = row.previousElementSibling;
      if (previous) row.parentElement.insertBefore(row, previous);
    } else if (action.dataset.technologyAction === "down") {
      const next = row.nextElementSibling;
      if (next) row.parentElement.insertBefore(next, row);
    }
    syncTechnologyPicker();
    schedule();
  });
  syncTechnologyPicker();

  const initialFindings = JSON.parse(form.dataset.publishFindings || "[]");
  showFindings(initialFindings);
  if (initialFindings.length) {
    status.textContent =
      "Saved · " + initialFindings.length + " publication issue" +
      (initialFindings.length === 1 ? "" : "s");
  }

  window.addEventListener("beforeunload", (event) => {
    if (!dirty && !saving && !uploading) return;
    event.preventDefault();
    event.returnValue = "";
  });
  document.addEventListener("content-deleted", () => {
    window.clearTimeout(timer);
    dirty = false;
    saving = false;
    queued = false;
  });
})();
`;
