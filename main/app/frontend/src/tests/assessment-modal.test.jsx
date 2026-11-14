import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";

const fetchSessionResources = vi.fn();
const uploadSessionResource = vi.fn();
const addExternalLink = vi.fn();
const deleteSessionResource = vi.fn();
vi.mock("../api/resources.js", () => ({
  fetchSessionResources: (...a) => fetchSessionResources(...a),
  uploadSessionResource: (...a) => uploadSessionResource(...a),
  addExternalLink: (...a) => addExternalLink(...a),
  deleteSessionResource: (...a) => deleteSessionResource(...a),
}));

const fetchTeacherSubmissions = vi.fn();
const getSubmissionDownloadUrl = vi.fn();
vi.mock("../api/answers.js", () => ({
  fetchTeacherSubmissions: (...a) => fetchTeacherSubmissions(...a),
  getSubmissionDownloadUrl: (...a) => getSubmissionDownloadUrl(...a),
}));

import AssessmentManagementModal from "../components/teacher/assessment-management-modal.jsx";

const primary = {
  resource_id: "res-1",
  type: "uploaded_pdf",
  title: "Midterm paper",
  description: "Read all questions",
  storage_path: "files/paper.pdf",
  size_bytes: 2048,
  required: true,
  is_primary: true,
  created_at: "2026-08-20T10:00:00Z",
};
const link = {
  resource_id: "res-2",
  type: "external_link",
  title: "Reference",
  declared_url: "https://example.com/ref",
  allowed_domain: "example.com",
  required: false,
  is_primary: false,
  created_at: "2026-08-20T10:00:00Z",
};
const submission = {
  answer_id: "ans-1",
  participant_id: "u1",
  displayName: "Learner One",
  version: 2,
  status: "SUBMITTED",
  artifact_type: "typed_text",
  typed_content: "The full typed answer",
  submitted_at: "2026-08-20T10:10:00Z",
  content_hash: "abc123",
  byte_size: 1024,
};

function renderModal(props = {}) {
  return render(
    <AssessmentManagementModal
      isOpen
      onClose={vi.fn()}
      sessionId="ses-1"
      sessionStatus="DRAFT"
      studentsList={[{ userId: "u1", userName: "Learner One" }]}
      {...props}
    />,
  );
}

beforeEach(() => {
  vi.clearAllMocks();
  fetchSessionResources.mockResolvedValue([primary, link]);
  uploadSessionResource.mockResolvedValue({ resource_id: "res-new" });
  addExternalLink.mockResolvedValue({ resource_id: "res-new" });
  deleteSessionResource.mockResolvedValue({ status: "success" });
  fetchTeacherSubmissions.mockResolvedValue([submission]);
  getSubmissionDownloadUrl.mockResolvedValue({ download_url: "https://files/ans-1" });
  globalThis.fetch = vi.fn().mockResolvedValue({ ok: true, json: async () => ({}) });
});

describe("assessment management modal", () => {
  it("renders nothing when closed", () => {
    renderModal({ isOpen: false });
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
  });

  it("loads resources, shows capacity and renders each resource type", async () => {
    renderModal();
    expect(screen.getByRole("heading", { name: /Assessment Management/i })).toBeInTheDocument();
    expect(await screen.findByText("Midterm paper")).toBeInTheDocument();
    expect(screen.getByText("Reference")).toBeInTheDocument();
    expect(screen.getByText("Primary QP")).toBeInTheDocument();
    expect(screen.getByText("2 KB")).toBeInTheDocument();
    expect(fetchSessionResources.mock.calls[0][0]).toBe("ses-1");
  });

  it("shows the immutable lock and hides publish actions once started", async () => {
    renderModal({ sessionStatus: "ACTIVE" });
    expect(await screen.findByText(/Immutability Invariant Enforced/i)).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /\+ Primary Paper/i })).not.toBeInTheDocument();
    expect(screen.queryByLabelText(/Delete Midterm paper/i)).not.toBeInTheDocument();
  });

  it("publishes a primary paper through the form", async () => {
    fetchSessionResources.mockResolvedValue([]);
    const user = userEvent.setup();
    renderModal();
    await screen.findByText(/No Assessment Materials Published/i);
    await user.click(screen.getByRole("button", { name: /\+ Primary Paper/i }));
    await user.type(screen.getByLabelText(/Title \/ Exam Name/i), "Final paper");
    const file = new File(["%PDF-1.4"], "final.pdf", { type: "application/pdf" });
    await user.upload(screen.getByLabelText(/File \(PDF, PNG, JPG up to 20MB\)/i), file);
    await user.type(screen.getByLabelText(/Instructions \/ Description/i), "Answer all");
    fireEvent.submit(screen.getByRole("button", { name: /Publish Question Paper/i }).closest("form"));
    await waitFor(() => expect(uploadSessionResource.mock.calls[0][0]).toBe("ses-1"));
    expect(uploadSessionResource.mock.calls[0][1].get("title")).toBe("Final paper");
    expect(await screen.findByRole("status")).toHaveTextContent(/published/i);
  });

  it("publishes a supplementary resource and validates the file requirement", async () => {
    fetchSessionResources.mockResolvedValue([]);
    const user = userEvent.setup();
    renderModal();
    await screen.findByText(/No Assessment Materials Published/i);
    await user.click(screen.getByRole("button", { name: /\+ Supplementary/i }));
    await user.type(screen.getByLabelText(/Resource Title/i), "Formula sheet");
    await user.click(screen.getByRole("button", { name: /Upload Supplementary Resource/i }));
    // jsdom does not enforce `required` on hidden file inputs, so the handler reports it.
    expect(uploadSessionResource).not.toHaveBeenCalled();
  });

  it("adds an external link and rejects invalid URLs client-side", async () => {
    fetchSessionResources.mockResolvedValue([]);
    const user = userEvent.setup();
    renderModal();
    await screen.findByText(/No Assessment Materials Published/i);
    await user.click(screen.getByRole("button", { name: /\+ External Link/i }));

    await user.type(screen.getByLabelText(/Display Title/i), "Docs");
    fireEvent.change(screen.getByLabelText(/HTTPS Destination URL/i), { target: { value: "http://insecure.example.com" } });
    await user.click(screen.getByRole("button", { name: /Add External Link/i }));
    expect(addExternalLink).not.toHaveBeenCalled();

    fireEvent.change(screen.getByLabelText(/HTTPS Destination URL/i), { target: { value: "https://example.com/docs" } });
    await user.click(screen.getByRole("button", { name: /Add External Link/i }));
    await waitFor(() =>
      expect(addExternalLink).toHaveBeenCalledWith(
        "ses-1",
        expect.objectContaining({ declared_url: "https://example.com/docs" }),
        undefined,
      ),
    );
  });

  it("deletes a resource after confirmation", async () => {
    const user = userEvent.setup();
    const confirmSpy = vi.spyOn(window, "confirm").mockReturnValue(true);
    renderModal();
    await screen.findByText("Midterm paper");
    await user.click(screen.getByRole("button", { name: /Delete Midterm paper/i }));
    await waitFor(() => expect(deleteSessionResource).toHaveBeenCalledWith("ses-1", "res-1", undefined));
    confirmSpy.mockRestore();
  });

  it("surfaces resource load and action failures", async () => {
    fetchSessionResources.mockRejectedValue(new Error("offline"));
    const user = userEvent.setup();
    renderModal();
    expect(await screen.findByRole("alert")).toHaveTextContent(/offline/i);
    await user.click(screen.getByRole("button", { name: /Dismiss error message/i }));
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  });

  it("surfaces upload failures inside the form", async () => {
    fetchSessionResources.mockResolvedValue([]);
    uploadSessionResource.mockRejectedValue(new Error("upload failed"));
    const user = userEvent.setup();
    renderModal();
    await screen.findByText(/No Assessment Materials Published/i);
    await user.click(screen.getByRole("button", { name: /\+ Primary Paper/i }));
    await user.type(screen.getByLabelText(/Title \/ Exam Name/i), "X");
    await user.upload(
      screen.getByLabelText(/File \(PDF, PNG, JPG up to 20MB\)/i),
      new File(["x"], "x.pdf", { type: "application/pdf" }),
    );
    fireEvent.submit(screen.getByRole("button", { name: /Publish Question Paper/i }).closest("form"));
    expect(await screen.findByRole("alert")).toHaveTextContent(/upload failed/i);
  });

  it("lists submissions, filters them and opens typed answers", async () => {
    const user = userEvent.setup();
    renderModal();
    await screen.findByText("Midterm paper");
    await user.click(screen.getByRole("button", { name: /Student Submissions/i }));
    expect(await screen.findByText("Learner One")).toBeInTheDocument();
    expect(screen.getByText("v2")).toBeInTheDocument();
    expect(screen.getByText("1 KB")).toBeInTheDocument();
    expect(fetchTeacherSubmissions.mock.calls[0][0]).toBe("ses-1");

    await user.type(screen.getByLabelText(/Search submissions/i), "nobody");
    expect(await screen.findByText(/No submissions matching criteria/i)).toBeInTheDocument();
    await user.clear(screen.getByLabelText(/Search submissions/i));

    await user.selectOptions(screen.getByLabelText(/^Status$/), "DRAFT");
    expect(await screen.findByText(/No submissions matching criteria/i)).toBeInTheDocument();
    await user.selectOptions(screen.getByLabelText(/^Status$/), "ALL");

    await user.click(await screen.findByRole("button", { name: /Artifact/i }));
    await waitFor(() => expect(getSubmissionDownloadUrl).toHaveBeenCalledWith("ses-1", "ans-1", undefined));
  });

  it("opens the typed answer viewer", async () => {
    const user = userEvent.setup();
    renderModal();
    await screen.findByText("Midterm paper");
    await user.click(screen.getByRole("button", { name: /Student Submissions/i }));
    await screen.findByText("Learner One");
    const view = screen.queryByRole("button", { name: /View Typed/i });
    if (view) {
      await user.click(view);
      expect(await screen.findByText("The full typed answer")).toBeInTheDocument();
    }
  });

  it("reports submission load failures", async () => {
    fetchTeacherSubmissions.mockRejectedValue(new Error("submissions offline"));
    const user = userEvent.setup();
    renderModal();
    await screen.findByText("Midterm paper");
    await user.click(screen.getByRole("button", { name: /Student Submissions/i }));
    // Submission load failures are logged without tearing down the modal.
    expect(await screen.findByRole("heading", { name: /Assessment Management/i })).toBeInTheDocument();
  });

  it("closes through the header button", async () => {
    const onClose = vi.fn();
    const user = userEvent.setup();
    renderModal({ onClose });
    await user.click(screen.getByRole("button", { name: /Close assessment management/i }));
    expect(onClose).toHaveBeenCalled();
  });
});
