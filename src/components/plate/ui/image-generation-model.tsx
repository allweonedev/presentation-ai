import { ImagePlugin } from "@platejs/media/react";
import { useEditorRef } from "platejs/react";
import { useSession } from "next-auth/react";
import { useState } from "react";
import { toast } from "sonner";

import {
  generateImageAction,
  preparePixelRouterImage,
} from "@/app/_actions/apps/image-studio/generate";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { type ImageModelList } from "@/constants/image-models";
import { raiseError } from "@/lib/raise-error";
import { useNotesState } from "@/states/notes-state";

type StudioModel = ImageModelList | "pixelrouter/auto";

const MODEL_OPTIONS = [
  {
    label: "Flux 2 Flash",
    value: "fal-ai/flux-2/flash",
  },
  {
    label: "Flux Dev",
    value: "fal-ai/flux/dev",
  },
  {
    label: "Flux 2 Pro",
    value: "fal-ai/flux-2-pro",
  },
];

function GenerateImageDialogContent({
  setOpen,
  isGenerating,
  setIsGenerating,
}: {
  setOpen: (value: boolean) => void;
  isGenerating: boolean;
  setIsGenerating: (value: boolean) => void;
}) {
  const { data: session } = useSession();
  const editor = useEditorRef();
  const [prompt, setPrompt] = useState("");
  const [selectedModel, setSelectedModel] = useState<StudioModel>(
    "fal-ai/flux-2/flash",
  );

  const [invalidTicket, setInvalidTicket] = useState<string>();

  const generateImage = async (restart = false) => {
    if (!prompt.trim()) {
      toast.error("Please enter a prompt");
      return;
    }

    setIsGenerating(true);

    try {
      // Keep only a digest and a signed request ticket across dialog closes and reloads.
      let slot: string | undefined;
      let request: string | undefined;
      if (selectedModel === "pixelrouter/auto") {
        const digest = await crypto.subtle.digest(
          "SHA-256",
          new TextEncoder().encode(JSON.stringify([session?.user.id, prompt])),
        );
        slot =
          "pixelrouter:" +
          Array.from(new Uint8Array(digest), (byte) =>
            byte.toString(16).padStart(2, "0"),
          ).join("");
        const previous = sessionStorage.getItem(slot);
        if (restart) {
          if (!invalidTicket || previous !== invalidTicket)
            throw new Error(
              "Recovery changed. Retry to check the current request.",
            );
          if (
            !window.confirm(
              "Have you checked Pixel Router activity? Starting over may charge you again.",
            )
          )
            return;
        }
        request =
          previous && !restart
            ? previous
            : await preparePixelRouterImage(prompt, "16:9");
        // Replace a stale ticket only once the new one is ready to persist.
        sessionStorage.setItem(slot, request);
        setInvalidTicket(undefined);
      }
      const result = await generateImageAction(
        prompt,
        selectedModel,
        "16:9",
        request,
      );

      if (!result.success || !("image" in result) || !result.image?.url) {
        if (request && "invalidTicket" in result && result.invalidTicket)
          setInvalidTicket(request);
        if (slot && "rejected" in result && result.rejected)
          sessionStorage.removeItem(slot);
        raiseError(new Error(result.error ?? "Failed to generate image"));
      }

      editor.tf.insertNodes({
        children: [{ text: "" }],
        type: ImagePlugin.key,
        url: result.image.url,
        query: prompt,
      });

      if (slot) sessionStorage.removeItem(slot);
      setOpen(false);
      toast.success("Image generated successfully!");
    } catch (error) {
      toast.error(
        error instanceof Error ? error.message : "Failed to generate image",
      );
    } finally {
      setIsGenerating(false);
    }
  };

  return (
    <>
      <AlertDialogHeader>
        <AlertDialogTitle>Generate Image with AI</AlertDialogTitle>
        <AlertDialogDescription>
          Enter a detailed description of the image you want to generate
        </AlertDialogDescription>
      </AlertDialogHeader>

      <div className="space-y-4">
        <div className="relative w-full">
          <Label htmlFor="prompt">Prompt</Label>
          <Input
            id="prompt"
            className="w-full"
            value={prompt}
            onChange={(e) => {
              setPrompt(e.target.value);
              setInvalidTicket(undefined);
            }}
            onKeyDown={(e) => {
              if (e.key === "Enter" && !isGenerating && !invalidTicket)
                void generateImage();
            }}
            type="text"
            autoFocus
            disabled={isGenerating}
          />
        </div>

        {invalidTicket &&
          !isGenerating &&
          selectedModel === "pixelrouter/auto" && (
            <div role="alert" className="space-y-2 text-sm">
              <p>
                This request can no longer be verified. Check{" "}
                <a
                  className="underline"
                  href="https://pixelrouter.ai/dashboard?tab=usage"
                  target="_blank"
                  rel="noopener noreferrer"
                >
                  Pixel Router activity
                </a>{" "}
                for a completed image before starting a new paid request.
              </p>
            </div>
          )}
        {isGenerating && (
          <div className="mt-4 space-y-3">
            <div className="h-64 w-full animate-pulse rounded-lg bg-gray-200 dark:bg-gray-800" />
            <div className="text-center text-sm text-gray-500">
              Generating your image…
            </div>
          </div>
        )}
      </div>

      <AlertDialogFooter>
        <Select
          value={selectedModel}
          onValueChange={(value) => {
            setSelectedModel(value as StudioModel);
            setInvalidTicket(undefined);
          }}
          disabled={isGenerating}
        >
          <SelectTrigger className="w-full">
            <SelectValue placeholder="Select a model" />
          </SelectTrigger>
          <SelectContent>
            {session?.user.isAdmin && (
              <SelectItem value="pixelrouter/auto">
                Pixel Router (Auto)
              </SelectItem>
            )}
            {MODEL_OPTIONS.map((option) => (
              <SelectItem key={option.value} value={option.value}>
                {option.label}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
        <div className="flex gap-2">
          <AlertDialogCancel disabled={isGenerating}>Cancel</AlertDialogCancel>
          <AlertDialogAction
            onClick={(e) => {
              e.preventDefault();
              void generateImage(!!invalidTicket);
            }}
            disabled={isGenerating}
          >
            {isGenerating
              ? "Generating..."
              : invalidTicket
                ? "Discard ticket and restart"
                : "Generate"}
          </AlertDialogAction>
        </div>
      </AlertDialogFooter>
    </>
  );
}

export default function ImageGenerationModel() {
  const { isImageGenerationModelOpen, setIsImageGenerationModelOpen } =
    useNotesState();
  const [isGenerating, setIsGenerating] = useState(false);
  return (
    <AlertDialog
      open={isImageGenerationModelOpen}
      onOpenChange={(value) => {
        setIsImageGenerationModelOpen(value);
        setIsGenerating(false);
      }}
    >
      <AlertDialogContent className="gap-6">
        <GenerateImageDialogContent
          setOpen={setIsImageGenerationModelOpen}
          isGenerating={isGenerating}
          setIsGenerating={setIsGenerating}
        />
      </AlertDialogContent>
    </AlertDialog>
  );
}
