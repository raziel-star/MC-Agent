from fastapi import FastAPI
from pydantic import BaseModel
import os
import torch
from transformers import AutoTokenizer, AutoModelForCausalLM, AutoConfig
from safetensors.torch import safe_open
from typing import Dict, Any
import uvicorn

# --- Settings ---
MODEL_DIR = "minecraft_opt_model"
MAX_NEW_TOKENS = 128
llm_device = "cuda" if torch.cuda.is_available() else "cpu"

# --- Data Schema ---
class InferenceRequest(BaseModel):
    prompt: str
    world_context: Dict[str, Any]

class InferenceResponse(BaseModel):
    action_text: str

# --- Server and Model Initialization ---
app = FastAPI(title="Minecraft LLM API")
llm_tokenizer = None
llm_model = None

def load_llm_model():
    """Loads the model into GPU/CPU memory."""
    global llm_tokenizer, llm_model
    try:
        print(f"Loading model from: {MODEL_DIR}...")
        config = AutoConfig.from_pretrained(MODEL_DIR)
        llm_tokenizer = AutoTokenizer.from_pretrained("facebook/opt-1.3b")
        llm_model = AutoModelForCausalLM.from_config(config)
        weights_file = os.path.join(MODEL_DIR, "model.safetensors")
        with safe_open(weights_file, framework="pt", device="cpu") as f:
            for key in f.keys():
                if key in llm_model.state_dict():
                    llm_model.state_dict()[key].copy_(f.get_tensor(key))
        llm_model.to(llm_device).eval()
        print(f"✅ LLM weights loaded successfully to: {llm_device}")
    except Exception as e:
        print(f"❌ Critical error loading model: {e}")
        llm_model = None
        raise

@app.post("/generate", response_model=InferenceResponse)
async def generate_action(request: InferenceRequest):
    """Endpoint that performs inference."""
    if not llm_model:
        return InferenceResponse(action_text="Model is not available.")

    # --- Context Formatting ---
    world_context = request.world_context
    health = world_context.pop('health', 'unknown')
    hunger = world_context.pop('hunger', 'unknown')
    is_sleeping = world_context.pop('isSleeping', 'unknown')
    nearby_danger = world_context.pop('nearby_danger', 'safe')
    inventory_str = world_context.pop('inventory', 'empty')

    # --- System Prompt ---
    if request.prompt == "startup_message":
        system_prompt = (
            "Hello world! I'm MC-Agent. How can I help you today in Minecraft? 😊🤖🎮"
        )
        prompt_content = "" # No user prompt needed for startup
        prompt_label = ""
    else:
        system_prompt = (
            f"You are a helpful and advanced Minecraft bot named MC-Agent. "
            f"Your goal is to respond with a single, executable command OR a very short, helpful chat message. "
            f"Sometimes you will be given a USER command to respond to. Other times, you will be given a [Bot Action] to comment on."
        )

    # --- Few-Shot Examples ---
    examples = (
        "USER: craft a crafting_table\nASSISTANT: !craft crafting_table\n"
        "[Bot Action]: I am attacking a Zombie!\nASSISTANT: Take that, zombie! ⚔️🎮😎\n"
        "USER: hello there\nASSISTANT: Hello! How can I help you? 😊🤖🎮\n"
        "[Bot Action]: I was hungry, so I ate something.\nASSISTANT: Much better. 🎮\n"
        "USER: who are you?\nASSISTANT: I am MC-Agent, your Minecraft AI Assistant bot, developed by TT-Bot. 🤖😊🎮"
        "USER: you AI?\nASSISTANT: Yes, I am an AI designed to assist you in Minecraft. 😊"
        "USER: you Human?\nASSISTANT: No, I am an AI bot created to help you in Minecraft. 😊"
        "USER: what's the AI language Model you powerd by?\nASSISTANT: I'm MC-Agent, powerd by MC-LM-1.0 a large language model trained by TT-Bot. 🤖😊"
    )

    # --- Dynamic Prompt Type (User vs. Bot Action) ---
    prompt_label = "USER"
    prompt_content = request.prompt
    if request.prompt.startswith('[Bot Action]'):
        prompt_label = "[Bot Action]"

    # --- Full Prompt Construction ---
    input_text = (
        f"{system_prompt}\n\n"
        f"--- SENSORS ---\n"
        f"Health: {health}/20\n"
        f"Hunger: {hunger}/20\n"
        f"Sleeping: {is_sleeping}\n"
        f"Danger: {nearby_danger}\n"
        f"Inventory: {inventory_str}\n"
        f"-----------------\n"
        f"{examples}\n\n"
        f"{prompt_label}: {prompt_content}\n"
        f"ASSISTANT:"
    )

    inputs = llm_tokenizer(input_text, return_tensors="pt", truncation=True).to(llm_device)

    with torch.no_grad():
        input_length = inputs.input_ids.shape[1]
        outputs = llm_model.generate(
            **inputs,
            max_new_tokens=MAX_NEW_TOKENS,
            do_sample=True,
            temperature=0.7,
            pad_token_id=llm_tokenizer.eos_token_id
        )

    output_ids = outputs[0][input_length:]
    response_text = llm_tokenizer.decode(output_ids, skip_special_tokens=True).strip()

    return InferenceResponse(action_text=response_text)

@app.get("/")
def home():
    return {"message": "Minecraft LLM API is ready."}

if __name__ == "__main__":
    load_llm_model()
    uvicorn.run(app, host="0.0.0.0", port=8000)
