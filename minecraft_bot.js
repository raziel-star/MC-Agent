
const mineflayer = require('mineflayer');
const axios = require('axios');
const { pathfinder, Movements } = require('mineflayer-pathfinder');
const { GoalFollow, GoalNear } = require('mineflayer-pathfinder').goals;
const collectBlock = require('mineflayer-collectblock').plugin;
const autoEat = require('mineflayer-auto-eat').plugin;
const pvp = require('mineflayer-pvp').plugin;
const armorManager = require('mineflayer-armor-manager');
let mcData = require('minecraft-data');

// --- הגדרות ---
const MC_HOST = process.env.MC_HOST || '192.168.7.8';
const MC_PORT = parseInt(process.env.MC_PORT || '1234');
const MC_USERNAME = process.env.MC_USERNAME || 'MC-Agent';
const LLM_API_URL = 'http://127.0.0.1:8000'; 
const LLM_TRIGGER_CHAR = '!';

// --- משתני מצב ---
let followingTarget = null;
let isFarming = false; // Used to control the farming loop
let currentTask = 'idle'; // Used for the world context

// --- יצירת הבוט ---
const bot = mineflayer.createBot({
    host: MC_HOST,
    port: MC_PORT,
    username: MC_USERNAME,
    auth: 'offline', 
    version: '1.20.1'
});

// --- טעינת תוספים ---
bot.loadPlugin(pathfinder);
bot.loadPlugin(collectBlock);
bot.loadPlugin(autoEat);
bot.loadPlugin(pvp);
bot.loadPlugin(armorManager);

// --- פונקציות שירות ---

function getWorldContext() {
    const nearbyItemEntities = Object.values(bot.entities).filter(e => e.name === 'item' && bot.entity.position.distanceTo(e.position) < 32);
    const nearbyItems = nearbyItemEntities.map(e => e.item?.name).filter(Boolean);

    return {
        game: 'Minecraft',
        health: bot.health,
        hunger: bot.food,
        position: `X:${bot.entity.position.x.toFixed(1)}, Y:${bot.entity.position.y.toFixed(1)}, Z:${bot.entity.position.z.toFixed(1)}`,
        biome: bot.blockAt(bot.entity.position)?.biome.name,
        isRaining: bot.isRaining,
        inventory: bot.inventory.items().map(i => `${i.count}x ${i.name}`).join(', ') || 'empty',
        current_task: currentTask,
        nearby_items: nearbyItems.length > 0 ? nearbyItems.join(', ') : 'none',
        nearby_danger: bot.nearestEntity(e => e.type === 'mob' && e.displayName !== 'Armor Stand') ? 'mob detected' : 'safe'
    };
}

async function generateAndChat(prompt) {
    try {
        const response = await axios.post(`${LLM_API_URL}/generate`, {
            prompt: prompt,
            world_context: getWorldContext()
        });
        const chatResponse = response.data.action_text.trim();
        if (chatResponse) {
            bot.chat(chatResponse);
        }
    } catch (error) {
        console.error(`❌ Failed to generate chat: ${error.message}`);
        bot.chat('I wanted to say something, but my brain is tired.');
    }
}

// --- פונקציות ניהול מצב ופעולות ---

async function collectNearestItem() {
    currentTask = 'collecting';
    const item = bot.nearestEntity(e => e.name === 'item');
    if (!item) {
        await generateAndChat("I was told to collect an item, but I don't see any nearby. Tell the user that.");
        return;
    }

    await generateAndChat(`I see a ${item.item?.name || 'item'} nearby. I will go and collect it now.`);
    
    bot.pathfinder.setGoal(new GoalNear(item.position.x, item.position.y, item.position.z, 1));

    bot.once('goal_reached', () => {
        bot.collectBlock.collect(item, async err => {
            if (err) {
                await generateAndChat(`I failed to collect the item. The error was: ${err.message}. Explain this to the user.`);
            } else {
                await generateAndChat(`I successfully collected the ${item.item?.name || 'item'}!`);
            }
            currentTask = 'idle';
        });
    });
}

async function depositInChest() {
    const chestBlock = bot.findBlock({
        matching: mcData.blocksByName.chest.id,
        maxDistance: 16
    });

    if (!chestBlock) {
        await generateAndChat("I've collected some items, but I can't find a chest nearby to store them.");
        return;
    }

    const chest = await bot.openChest(chestBlock);
    await generateAndChat("I've found a chest. Let me deposit the wheat I've gathered.");

    try {
        const wheat = bot.inventory.items().filter(i => i.name === 'wheat');
        for (const item of wheat) {
            await chest.deposit(item.type, null, item.count);
        }
        await generateAndChat("I've deposited the wheat in the chest.");
        chest.close();
    } catch (err) {
        await generateAndChat(`I had trouble depositing the wheat. The error is: ${err.message}`)
        chest.close();
    }
}

async function farmSingleCrop() {
    const mcData = require('minecraft-data')(bot.version);
    const wheatBlock = bot.findBlock({
        matching: mcData.blocksByName.wheat.id,
        maxDistance: 32,
        useExtraInfo: (block) => block.metadata === 7 // Mature wheat
    });

    if (!wheatBlock) {
        return false; // No more crops to farm
    }

    try {
        await bot.collectBlock.collect(wheatBlock);
        await generateAndChat('I just harvested some wheat!');

        const dirtBlock = bot.blockAt(wheatBlock.position.offset(0, -1, 0));
        if (dirtBlock && dirtBlock.name === 'farmland') {
            const seeds = bot.inventory.items().find(i => i.name === 'wheat_seeds');
            if (seeds) {
                await bot.equip(seeds, 'hand');
                await bot.placeBlock(dirtBlock, { x: 0, y: 1, z: 0 });
                await generateAndChat('I have replanted the seeds.');
            } else {
                await generateAndChat("I harvested wheat, but I have no seeds to replant.");
            }
        }
        return true; // Farmed one crop successfully
    } catch (err) {
        await generateAndChat(`My attempt to farm a crop failed. The error was: ${err.message}.`);
        return false;
    }
}

async function startFarming() {
    if (isFarming) {
        await generateAndChat("I'm already farming! Use !stopfarm if you want me to stop.");
        return;
    }

    isFarming = true;
    currentTask = 'farming';
    await generateAndChat('OK, I will start farming continuously. I will harvest, replant, and store wheat until you tell me to stop.');

    while(isFarming) {
        const farmed = await farmSingleCrop();
        if (farmed) {
            await depositInChest();
            // Wait a moment before looking for the next crop
            await bot.waitForTicks(20); 
        } else {
            await generateAndChat("It seems there's no more mature wheat to farm nearby. I'll stop for now.");
            break; // Stop the loop
        }
    }

    isFarming = false;
    currentTask = 'idle';
}

async function stopFarming() {
    if (!isFarming) {
        await generateAndChat("I wasn't farming to begin with.");
        return;
    }
    isFarming = false;
    currentTask = 'idle';
    await generateAndChat("OK, I will stop farming now.");
}

async function hunt() {
    currentTask = 'hunting';
    const passiveMobs = ['cow', 'pig', 'sheep', 'chicken'];
    const target = bot.nearestEntity(e => e.type === 'mob' && passiveMobs.includes(e.name));

    if (!target) {
        await generateAndChat("I was told to hunt, but I don't see any animals nearby.");
        return;
    }

    await generateAndChat(`I see a ${target.name}! Time to hunt.`);
    
    try {
        await bot.pvp.attack(target);
        await generateAndChat(`The hunt was successful! I defeated the ${target.name}.`);
    } catch (err) {
        await generateAndChat(`My hunt for the ${target.name} failed. The error was: ${err.message}`);
    }
    currentTask = 'idle';
}

async function craftItem(count, itemName) {
    currentTask = 'crafting';
    const mcData = require('minecraft-data')(bot.version);
    const item = mcData.itemsByName[itemName];
    if (!item) {
        await generateAndChat(`I don't know what a "${itemName}" is. Please check the item name.`);
        return;
    }

    const recipe = bot.recipesFor(item.id, null, 1, null)[0];
    if (!recipe) {
        await generateAndChat(`I don't know how to craft a ${itemName}.`);
        return;
    }

    await generateAndChat(`I need to craft ${count} ${itemName}. Let me check if I have the ingredients.`);

    try {
        await bot.craft(recipe, count, null);
        await generateAndChat(`I have successfully crafted ${count} ${itemName}!`);
    } catch (err) {
        await generateAndChat(`I couldn't craft the ${itemName}. The error is: ${err.message}. This might be because I'm missing ingredients or a crafting table.`);
    }
    currentTask = 'idle';
}

async function followPlayer(username) {
    const target = bot.players[username]?.entity;
    if (!target) {
        await generateAndChat(`I want to follow ${username}, but I can't see them.`);
        return;
    }

    followingTarget = username;
    currentTask = `following ${username}`;
    await generateAndChat(`Ok, I am now following ${username}.`);
    const mcData = require('minecraft-data')(bot.version);
    const movements = new Movements(bot, mcData);
    bot.pathfinder.setMovements(movements);
    bot.pathfinder.setGoal(new GoalFollow(target, 1), true);
}

async function stopFollowing() {
    if (!followingTarget) {
        await generateAndChat("I was asked to stop following, but I wasn't following anyone to begin with.");
        return;
    }
    await generateAndChat(`I will stop following ${followingTarget}.`);
    followingTarget = null;
    currentTask = 'idle';
    bot.pathfinder.stop();
}

async function equipItem(itemName) {
    const item = bot.inventory.items().find(i => i.name.includes(itemName));
    if (!item) {
        await generateAndChat(`I searched my inventory for a ${itemName} to equip, but I don't have one.`);
        return;
    }
    try {
        await bot.equip(item, 'hand');
        await generateAndChat(`I have now equipped the ${itemName}.`);
    } catch (err) {
        await generateAndChat(`I tried to equip the ${itemName}, but something went wrong. The error is: ${err.message}`);
        console.error(err);
    }
}

async function giveItem(itemName, username) {
    const player = bot.players[username]?.entity;
    if (!player) {
        await generateAndChat(`I can't see ${username}, so I can't give them anything.`);
        return;
    }
    const item = bot.inventory.items().find(i => i.name.includes(itemName));
    if (!item) {
        await generateAndChat(`I want to give a ${itemName}, but I don't have any.`);
        return;
    }
    try {
        await generateAndChat(`I am giving my ${itemName} to ${username}.`);
        await bot.lookAt(player.position.offset(0, player.height, 0));
        await bot.tossStack(item);
    } catch (err) {
        await generateAndChat(`I failed to give the item. The error was: ${err.message}.`);
        console.error(err);
    }
}

async function attackPlayer(username) {
    const target = bot.players[username]?.entity;
    if (!target) {
        await generateAndChat(`I want to attack ${username}, but I can't see them.`);
        return;
    }

    currentTask = `attacking ${username}`;
    await generateAndChat(`Ok, I am now attacking ${username}.`);
    
    bot.pvp.attack(target);
}


// --- אירועי הבוט ---

bot.on('spawn', () => {
    console.log('✅ Bot is running');
    mcData = require('minecraft-data')(bot.version);
    bot.autoEat.options = {
        priority: 'foodPoints',
        startAt: 14,
        bannedFood: []
    };
    bot.armorManager.equipAll();
    generateAndChat("I have just spawned into the world! Give me a cool and creative startup message.");
});

bot.on('autoeat_started', async () => {
    console.log('Auto-eating started.');
    await generateAndChat("My hunger is low, so I'm going to eat something from my inventory.");
});

bot.on('autoeat_stopped', () => {
    console.log('Auto-eating stopped.');
});

bot.on('health', async () => {
    if (bot.health < 20 && bot.health % 5 === 0) { 
        await generateAndChat(`I just got hurt! My health is now ${bot.health}.`);
    }
});

bot.on('chat', async (username, message) => {
    if (username === bot.username) return;
    if (!message.startsWith(LLM_TRIGGER_CHAR)) {
        console.log(`[Chat] Non-command message from ${username}: ${message}`);
        return;
    }

    const rawCommand = message.substring(LLM_TRIGGER_CHAR.length).trim();
    const args = rawCommand.split(/ +/);
    const command = args.shift().toLowerCase();

    console.log(`[Chat] Command received from ${username}: ${rawCommand}`);
    console.log(`[Chat] Parsed command: ${command}, args: ${args}`);

    // --- Local Command Execution ---
    if (command === 'follow') {
        console.log(`[Chat] Executing command: follow`);
        return followPlayer(args.join(' '));
    } else if (command === 'stop') {
        console.log(`[Chat] Executing command: stop`);
        return stopFollowing();
    } else if (command === 'equip') {
        console.log(`[Chat] Executing command: equip`);
        return equipItem(args.join(' '));
    } else if (command === 'give') {
        console.log(`[Chat] Executing command: give`);
        return giveItem(args[0], username);
    } else if (command === 'pvp') {
        console.log(`[Chat] Executing command: pvp`);
        return attackPlayer(args.join(' '));
    } else if (command === 'collect') {
        console.log(`[Chat] Executing command: collect`);
        return collectNearestItem();
    } else if (command === 'farm') {
        console.log(`[Chat] Executing command: farm`);
        return startFarming();
    } else if (command === 'stopfarm') {
        console.log(`[Chat] Executing command: stopfarm`);
        return stopFarming();
    } else if (command === 'hunt') {
        console.log(`[Chat] Executing command: hunt`);
        return hunt();
    } else if (command === 'craft') {
        console.log(`[Chat] Executing command: craft`);
        const count = parseInt(args[0], 10);
        const itemName = args.slice(1).join('_');
        if (isNaN(count) || !itemName) {
            return generateAndChat("For the craft command, please tell me how many and what to craft, like this: !craft 1 crafting_table");
        }
        return craftItem(count, itemName);
    }

    // --- If not a command, treat as a prompt for the LLM ---
    const fullPrompt = message.substring(LLM_TRIGGER_CHAR.length).trim();
    try {
        const response = await axios.post(`${LLM_API_URL}/generate`, {
            prompt: fullPrompt,
            world_context: getWorldContext()
        });

        const actionText = response.data.action_text.trim();
        console.log(`[LLM Response] < ${actionText}`);
        
        // The LLM is just chatting, so say what it wants to say.
        bot.chat(actionText);

    } catch (error) {
        console.error(`❌ LLM API Error: ${error.message}`);
        bot.chat('My smart server is having issues.');
    }
});

bot.on('rain', () => {
    generateAndChat(bot.isRaining ? "It just started raining." : "The rain has stopped.");
});

bot.on('death', () => {
    generateAndChat("I have died! Let the user know I will respawn shortly.");
});

bot.on('playerJoined', (player) => {
    if (player.username !== bot.username) {
        generateAndChat(`A new player, ${player.username}, has joined the server. Greet them!`);
    }
});

bot.on('playerLeft', (player) => {
    if (player.username !== bot.username) {
        generateAndChat(`The player ${player.username} has left the server. Say goodbye.`);
    }
});

bot.on('error', (err) => console.error(`❌ Bot Error: ${err.message}`));
bot.on('end', () => {
    console.log('❌ Bot disconnected.');
});