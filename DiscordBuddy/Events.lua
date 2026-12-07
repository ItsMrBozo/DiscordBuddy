-- DiscordBuddy - event detection (posts + weekly stats).
-- Everything here is defensive: WoW: Forever and the Classic clients don't all
-- have the same events and functions, and some values can be "secret" (hidden
-- from addons) in combat or instances. Anything unavailable is skipped quietly.

local ADDON_NAME, ns = ...

local f = CreateFrame("Frame")
local handlers = {}
local playerGUID

local function S(v)            -- drop secret values
    if ns.IsSecret(v) then return nil end
    return v
end

local function On(event, fn)
    handlers[event] = fn
    pcall(f.RegisterEvent, f, event)
end

f:SetScript("OnEvent", function(_, event, ...)
    local fn = handlers[event]
    if fn and ns.db then
        local ok, err = pcall(fn, ...)
        if not ok and ns.db.debug then ns.Print(event .. " error: " .. tostring(err)) end
    end
end)

-- Turn a GlobalStrings format ("You receive loot: %s.") into a Lua pattern.
local function FormatToPattern(fmt)
    if type(fmt) ~= "string" then return nil end
    fmt = fmt:gsub("%%%d%$", "%%")                      -- "%1$s" -> "%s"
    fmt = fmt:gsub("([%(%)%.%+%-%*%?%[%]%^%$])", "%%%1")   -- escape magic chars
    fmt = fmt:gsub("%%s", "(.+)"):gsub("%%d", "(%%d+)")
    return "^" .. fmt
end

local function CharKey() return ns.PlayerName() end

-------------------------------------------------------------------------------
-- Level / max level
-------------------------------------------------------------------------------
On("PLAYER_LEVEL_UP", function(level)
    level = tonumber(S(level)) or ((UnitLevel("player") or 0) + 1)
    local s = ns.CurrentStats()
    if s then s.levelEnd = level end
    local max = GetMaxPlayerLevel and GetMaxPlayerLevel()
    if max and level >= max and ns.db.events.maxlevel then
        ns.Post("maxlevel", { level = level })
    else
        ns.Post("level", { level = level })
    end
end)

-------------------------------------------------------------------------------
-- Professions
-------------------------------------------------------------------------------
local PROF_MILESTONES = { [75] = true, [150] = true, [225] = true, [300] = true, [375] = true, [450] = true }
local PROF_NAMES = {
    Alchemy = true, Blacksmithing = true, Enchanting = true, Engineering = true, Herbalism = true,
    Leatherworking = true, Mining = true, Skinning = true, Tailoring = true, Jewelcrafting = true,
    Inscription = true, Cooking = true, ["First Aid"] = true, Fishing = true,
}
local function IsProfession(name)
    if PROF_NAMES[name] then return true end
    if GetProfessions and GetProfessionInfo then
        local ok, res = pcall(function()
            for _, idx in ipairs({ GetProfessions() }) do
                if idx and GetProfessionInfo(idx) == name then return true end
            end
        end)
        if ok and res then return true end
    end
    return false
end

local skillPattern = FormatToPattern(SKILL_RANK_UP) or "^Your skill in (.+) has increased to (%d+)%."

On("CHAT_MSG_SKILL", function(msg)
    msg = S(msg)
    if type(msg) ~= "string" then return end
    local name, rank = msg:match(skillPattern)
    rank = tonumber(rank)
    if not name or not rank or not IsProfession(name) then return end
    local s = ns.CurrentStats()
    if s then
        s.profs = s.profs or {}
        s.profs[name] = rank
    end
    if PROF_MILESTONES[rank] then
        ns.Post("profession", { detail = name .. " " .. rank })
    end
end)

-------------------------------------------------------------------------------
-- Reputation tiers (Honored and up)
-------------------------------------------------------------------------------
local standings, repTimer

local function ScanFactions()
    local result = {}
    if not (C_Reputation and C_Reputation.GetNumFactions and C_Reputation.GetFactionDataByIndex) then return result end
    for i = 1, C_Reputation.GetNumFactions() do
        local d = C_Reputation.GetFactionDataByIndex(i)
        if type(d) == "table" and not d.isHeader and d.factionID and d.reaction and d.name then
            result[d.factionID] = { reaction = d.reaction, name = d.name }
        end
    end
    return result
end

local function CheckFactions()
    repTimer = nil
    local now = ScanFactions()
    if standings then
        for id, d in pairs(now) do
            local before = standings[id]
            if before and d.reaction > before.reaction and d.reaction >= 6 then
                local label = _G["FACTION_STANDING_LABEL" .. d.reaction] or ("standing " .. d.reaction)
                ns.StatAdd("repUps", 1)
                ns.Post("reputation", { detail = label .. " with " .. d.name })
            end
        end
    end
    standings = now
end

On("UPDATE_FACTION", function()
    if not repTimer then repTimer = C_Timer.After(2, CheckFactions) or true end
end)

-------------------------------------------------------------------------------
-- Loot, gathering
-------------------------------------------------------------------------------
-- gathering spell -> type (herb / ore / skin); fishing is counted from loot
local GATHER_SPELLS = { ["Herb Gathering"] = "herb", ["Herbalism"] = "herb", ["Mining"] = "ore",
                        ["Skinning"] = "skin" }
local GATHER_IDS = { [2366] = "herb", [2368] = "herb", [3570] = "herb", [11993] = "herb",
                     [2575] = "ore", [2576] = "ore", [3564] = "ore", [10248] = "ore",
                     [8613] = "skin", [8617] = "skin", [8618] = "skin", [10768] = "skin" }
local lastGather, lastGatherType = -100, nil

ns.lastCast = nil     -- { name, time } of your last successful cast (World PvP kill)

On("UNIT_SPELLCAST_SUCCEEDED", function(unit, _, spellID)
    if S(unit) ~= "player" then return end
    spellID = S(spellID)
    if not spellID then return end
    local name = (C_Spell and C_Spell.GetSpellName and C_Spell.GetSpellName(spellID))
        or (GetSpellInfo and GetSpellInfo(spellID))
    if S(name) then ns.lastCast = { name = S(name), time = GetTime() } end
    local kind = GATHER_IDS[spellID] or (name and GATHER_SPELLS[S(name)])
    if kind then
        ns.StatAdd(kind .. "Nodes", 1)
        lastGather, lastGatherType = GetTime(), kind
    end
end)

local selfLootPrefixes = {}
for _, g in ipairs({ "LOOT_ITEM_SELF", "LOOT_ITEM_SELF_MULTIPLE", "LOOT_ITEM_PUSHED_SELF",
                     "LOOT_ITEM_PUSHED_SELF_MULTIPLE", "LOOT_ITEM_CREATED_SELF" }) do
    local fmt = _G[g]
    if type(fmt) == "string" then
        local prefix = fmt:match("^(.-)%%")
        if prefix and prefix ~= "" then selfLootPrefixes[#selfLootPrefixes + 1] = prefix end
    end
end
if #selfLootPrefixes == 0 then selfLootPrefixes = { "You receive loot: ", "You receive item: " } end

local function IsSelfLoot(msg, guid)
    guid = S(guid)
    if guid and playerGUID and guid ~= "" then return guid == playerGUID end
    for _, p in ipairs(selfLootPrefixes) do
        if msg:sub(1, #p) == p then return true end
    end
    return false
end

local function ItemQuality(link)
    local q = tonumber(link:match("|cnIQ(%d):"))
    if q then return q end
    if C_Item and C_Item.GetItemInfo then
        local _, _, quality = C_Item.GetItemInfo(link)
        return tonumber(quality)
    end
end

local function ItemSellPrice(link)
    if C_Item and C_Item.GetItemInfo then
        local ok, price = pcall(function() return select(11, C_Item.GetItemInfo(link)) end)
        if ok then return tonumber(price) end
    end
end

-- Fishing: a loot window from a catch. Its items are counted from the chat
-- loot messages that follow (credited to "fish").
On("LOOT_OPENED", function()
    if IsFishingLoot and S(IsFishingLoot()) then
        ns.StatAdd("fishNodes", 1)
        lastGather, lastGatherType = GetTime(), "fish"
    end
end)

On("CHAT_MSG_LOOT", function(msg, ...)
    msg = S(msg)
    if type(msg) ~= "string" then return end
    local guid = select(11, ...)
    if not IsSelfLoot(msg, guid) then return end
    local link = msg:match("(|c[^|]*|Hitem:.-|h.-|h|r)") or msg:match("(|Hitem:.-|h.-|h)")
    if not link then return end
    local name = link:match("%[(.-)%]") or "?"
    local count = tonumber(msg:match("|rx(%d+)") or msg:match("x(%d+)%.?$")) or 1

    if lastGatherType and GetTime() - lastGather < 3 then
        ns.StatAdd(lastGatherType .. "Items", count)
    end

    local quality = ItemQuality(link) or 1
    local price = ItemSellPrice(link)
    if price and price > 0 then
        ns.StatBest("bestLoot", { name = name, value = price * count })
    end
    ns.StatBest("rarestLoot", { name = name, value = quality })
    if quality >= 4 then ns.Post("loot", { detail = name }) end
end)

-------------------------------------------------------------------------------
-- Kills, rares, bosses
-------------------------------------------------------------------------------
local rares, rareCount = {}, 0
local elites, eliteCount = {}, 0
local RARE = { rare = true, rareelite = true, worldboss = true }

local players, playerCount = {}, 0    -- player GUID -> level seen
local hitOn, hitCount = {}, 0         -- player GUID -> last hit they took
local fightFoes = nil                 -- during combat: GUID -> { name, dmg }
local enemyPlayers = {}               -- enemy player name -> last seen (PvP death check)

local function NoteEnemyPlayer(unit)
    if not unit or not (UnitIsPlayer and S(UnitIsPlayer(unit))) then return end
    if not (UnitCanAttack and S(UnitCanAttack("player", unit))) then return end
    local name = S(UnitName(unit))
    if name then enemyPlayers[name] = GetTime() end
end

-- Remember an enemy you're fighting (biggest-fight foe in the weekly recap).
local function NoteFoe(unit, dmg)
    if not fightFoes or not unit then return end
    if not (UnitCanAttack and S(UnitCanAttack("player", unit))) then return end
    local guid = S(UnitGUID(unit))
    if not guid then return end
    local foe = fightFoes[guid]
    if not foe then
        local name = S(UnitName(unit))
        if not name then return end
        foe = { name = name, dmg = 0, player = guid:sub(1, 7) == "Player-" }
        fightFoes[guid] = foe
    end
    foe.dmg = foe.dmg + (dmg or 0)
end

local function NoteUnit(unit)
    local guid = S(UnitGUID(unit))
    if not guid or rares[guid] then return end
    if guid:sub(1, 7) == "Player-" then
        NoteEnemyPlayer(unit)
        if not players[guid] then
            playerCount = playerCount + 1
            if playerCount > 500 then wipe(players); playerCount = 0 end
        end
        local lvl = S(UnitLevel(unit))
        players[guid] = (lvl and lvl > 0) and lvl or "??"
        return
    end
    local cls = S(UnitClassification(unit))
    if cls and RARE[cls] then
        rareCount = rareCount + 1
        if rareCount > 200 then wipe(rares); rareCount = 0 end
        rares[guid] = S(UnitName(unit)) or "a rare"
    elseif cls == "elite" and not elites[guid] then
        eliteCount = eliteCount + 1
        if eliteCount > 300 then wipe(elites); eliteCount = 0 end
        elites[guid] = S(UnitName(unit)) or "an elite"
    end
end

-- Solo, open world only: elites are everywhere in dungeons and raids.
local function Solo()
    if IsInGroup and IsInGroup() then return false end
    if IsInInstance then
        local inInstance, kind = IsInInstance()
        if S(inInstance) and S(kind) ~= "none" then return false end
    end
    return true
end

On("PLAYER_TARGET_CHANGED", function()
    NoteUnit("target")
    NoteFoe("target", 0)
end)
On("UPDATE_MOUSEOVER_UNIT", function() NoteUnit("mouseover") end)
On("NAME_PLATE_UNIT_ADDED", function(unit) unit = S(unit); if unit then NoteUnit(unit) end end)

On("PARTY_KILL", function(attacker, target)
    attacker, target = S(attacker), S(target)
    if not attacker then return end
    local petGUID = S(UnitGUID("pet"))
    if target and target:sub(1, 7) == "Player-" and (attacker == playerGUID or attacker == petGUID) then
        ns.WorldPvPKill(target, attacker == petGUID)
        return
    end
    if attacker ~= playerGUID then return end
    ns.StatAdd("kills", 1)
    if target and rares[target] then
        ns.StatAdd("rareKills", 1)
        ns.Post("rare", { detail = rares[target] })
        rares[target] = nil
    elseif target and elites[target] then
        local name = elites[target]
        elites[target] = nil
        if Solo() then
            ns.StatAdd("eliteKills", 1)
            ns.Post("elite", { detail = name })
        end
    end
end)

local function BossKilled(id, name)
    id, name = S(id), S(name)
    if not id or not name then return end
    ns.StatAdd("bosses", 1)
    local db = ns.db
    db.bossKills = db.bossKills or {}
    local key = CharKey()
    db.bossKills[key] = db.bossKills[key] or {}
    if not db.bossKills[key][id] then
        db.bossKills[key][id] = true
        ns.Post("boss", { detail = name })
    end
end
local lastBoss
On("BOSS_KILL", function(id, name) lastBoss = id; BossKilled(id, name) end)
On("ENCOUNTER_END", function(id, name, _, _, success)
    if S(success) == 1 and S(id) ~= lastBoss then BossKilled(id, name) end
end)

-------------------------------------------------------------------------------
-- Gold
-------------------------------------------------------------------------------
local GOLD_MILESTONES = { 10, 100, 500, 1000, 5000, 10000, 50000, 100000 }
local lastMoney

On("PLAYER_MONEY", function()
    local m = S(GetMoney())
    if not m then return end
    if lastMoney and m > lastMoney then
        ns.StatAdd("gold", m - lastMoney)
        local db = ns.db
        db.goldMilestones = db.goldMilestones or {}
        local key = CharKey()
        local best = db.goldMilestones[key] or 0
        for _, g in ipairs(GOLD_MILESTONES) do
            local c = g * 10000
            if lastMoney < c and m >= c and g > best then
                best = g
                db.goldMilestones[key] = g
                ns.Post("gold", { detail = g .. " gold" })
            end
        end
    end
    lastMoney = m
end)

-------------------------------------------------------------------------------
-- Experience gained (weekly recap): the change in UnitXP, across level-ups
-------------------------------------------------------------------------------
local xpLast, xpMax, xpLevel

local function XPSnapshot()
    xpLast, xpMax, xpLevel = S(UnitXP("player")), S(UnitXPMax("player")), S(UnitLevel("player"))
end

On("PLAYER_XP_UPDATE", function(unit)
    if unit and S(unit) ~= "player" then return end
    local xp, max, level = S(UnitXP("player")), S(UnitXPMax("player")), S(UnitLevel("player"))
    if not xp or not max or not level then return end
    if xpLast and xpLevel then
        local gained
        if level == xpLevel then
            gained = xp - xpLast
        elseif level == xpLevel + 1 and xpMax then
            gained = (xpMax - xpLast) + xp      -- rolled over into the next level
        end
        if gained and gained > 0 then ns.StatAdd("xp", gained) end
    end
    xpLast, xpMax, xpLevel = xp, max, level
end)

-------------------------------------------------------------------------------
-- World PvP kill: an enemy player you (or your pet) killed in the open world
-------------------------------------------------------------------------------
local SCHOOLS = { [1] = "Physical", [2] = "Holy", [4] = "Fire", [8] = "Nature",
                  [16] = "Frost", [32] = "Shadow", [64] = "Arcane" }

local function PvPNum(n)
    local s = tostring(math.floor(n))
    return (s:reverse():gsub("(%d%d%d)", "%1,"):reverse():gsub("^,", ""))
end

function ns.WorldPvPKill(guid, byPet)
    if IsInInstance then
        local inInstance, kind = IsInInstance()
        if S(inInstance) and S(kind) ~= "none" then return end   -- not BGs / arenas
    end
    ns.StatAdd("worldKills", 1)
    local cls, _, race, _, _, name = nil, nil, nil, nil, nil, nil
    if GetPlayerInfoByGUID then
        local ok, c, _, r, _, _, n = pcall(GetPlayerInfoByGUID, guid)
        if ok then cls, race, name = S(c), S(r), S(n) end
    end
    name = name or "an enemy player"
    local level = players[guid]
    local now = GetTime()
    local hit = hitOn[guid]
    if hit and now - hit.time > 3 then hit = nil end
    hitOn[guid] = nil

    -- what landed the blow: your last cast if it was just now, otherwise
    -- melee / auto attack (physical) or a damage-over-time tick
    local spell
    if byPet then
        spell = "pet"
        local petName = S(UnitName("pet"))
        if petName then spell = petName .. " (pet)" end
    elseif ns.lastCast and now - ns.lastCast.time <= 1.5 then
        spell = ns.lastCast.name
    elseif hit and hit.school and hit.school ~= 1 then
        spell = (SCHOOLS[hit.school] or "magic") .. " damage over time"
    else
        spell = "melee"
    end

    local who = "**" .. ns.Escape(name) .. "**"
    local desc = {}
    if level then desc[#desc + 1] = "level " .. level end
    if race then desc[#desc + 1] = race end
    if cls then desc[#desc + 1] = cls end
    if #desc > 0 then who = who .. " (" .. ns.Escape(table.concat(desc, " ")) .. ")" end
    local how = " with **" .. ns.Escape(spell) .. "**"
    if hit then
        how = how .. " for " .. PvPNum(hit.amount) .. " damage" .. (hit.crit and " (critical)" or "")
    end
    ns.Post("pvpkill", {
        detail = who .. how, detailRaw = true,
        fields = { victim = name, race = race or "", class = cls or "", vlevel = level or "",
                   spell = spell, damage = hit and PvPNum(hit.amount) or "" },
    })
end

-------------------------------------------------------------------------------
-- Death
-------------------------------------------------------------------------------
-- Who killed you comes from the game's Death Recap data (C_DeathRecap). If that
-- isn't available, fall back to the last hit you took (UNIT_COMBAT) and your
-- target, if it was attacking you.
local lastHit, lastRecapID = nil, 0

On("UNIT_COMBAT", function(unit, action, flag, amount, school)
    unit = S(unit)
    if not unit or S(action) ~= "WOUND" then return end
    if unit ~= "player" then
        local guid = S(UnitGUID(unit))
        local dmg = tonumber(S(amount))
        if dmg and dmg > 0 then NoteFoe(unit, dmg) end
        if guid and guid:sub(1, 7) == "Player-" then NoteEnemyPlayer(unit) end
        if guid and dmg and dmg > 0 and guid:sub(1, 7) == "Player-" and guid ~= playerGUID then
            if not hitOn[guid] then
                hitCount = hitCount + 1
                if hitCount > 200 then wipe(hitOn); hitCount = 0 end
            end
            hitOn[guid] = { amount = dmg, crit = S(flag) == "CRITICAL", school = tonumber(S(school)), time = GetTime() }
            if not players[guid] then NoteUnit(unit) end
        end
        return
    end
    amount = tonumber(S(amount))
    if amount and amount > 0 then
        lastHit = { amount = amount, crit = S(flag) == "CRITICAL", time = GetTime() }
    end
end)

local function RecapFn(name)
    return C_DeathRecap and type(C_DeathRecap[name]) == "function" and C_DeathRecap[name] or nil
end

local function HasRecap(id)
    local has = RecapFn("HasRecapEvents")
    if not has then return false end
    local ok, r = pcall(has, id)
    return ok and S(r) == true
end

local function NewestRecapID()
    local id = lastRecapID
    while HasRecap(id + 1) and id < lastRecapID + 50 do id = id + 1 end
    return id
end

local function Num(n)
    local s = tostring(math.floor(n))
    while true do
        local t, k = s:gsub("^(%d+)(%d%d%d)", "%1,%2")
        s = t
        if k == 0 then return s end
    end
end

local function KillingBlow()
    local get = RecapFn("GetRecapEvents")
    if not get then return nil, "no recap API" end
    local id = RecapFn("HasRecapEvents") and NewestRecapID() or (lastRecapID + 1)
    if id <= lastRecapID then return nil, "no new recap" end
    lastRecapID = id
    local ok, events = pcall(get, id)
    if not ok or type(events) ~= "table" or #events == 0 then return nil, "recap empty" end
    -- the killing blow is the most recent event
    local best
    for _, e in ipairs(events) do
        if type(e) == "table" then
            local t = tonumber(S(e.timestamp)) or 0
            if not best or t >= (tonumber(S(best.timestamp)) or 0) then best = e end
        end
    end
    if not best then return nil, "recap unreadable" end
    local amount = tonumber(S(best.amount))
    local event = S(best.event)
    local ability = S(best.spellName)
    if not ability and type(event) == "string" and event:find("^SWING") then ability = "Melee" end
    if type(event) == "string" and event:find("ENVIRONMENTAL") then
        ability = string.lower(S(best.environmentalType) or ability or "the environment")
    end
    return {
        killerGUID = S(best.sourceGUID),
        killer   = S(best.sourceName),
        ability  = ability,
        amount   = amount,
        overkill = tonumber(S(best.overkill)),
        crit     = S(best.critical) == true,
    }, "recap"
end

local function Fallback()
    local info = {}
    if lastHit and GetTime() - lastHit.time < 5 then
        info.amount, info.crit = lastHit.amount, lastHit.crit
    end
    pcall(function()
        if UnitExists("target") and UnitCanAttack("player", "target") and UnitIsUnit("targettarget", "player") then
            info.killer = S(UnitName("target"))
            info.byPlayer = S(UnitIsPlayer("target")) and true or nil
        end
    end)
    return info
end

local function DeathDetail(info, drop)
    drop = drop or {}
    info = { killer = info.killer, ability = info.ability, amount = info.amount,
             overkill = not drop.overkill and info.overkill or nil, crit = not drop.crit and info.crit,
             env = info.env }
    if drop.ability then info.ability = nil end
    if drop.amount then info.amount = nil end
    local E = ns.Escape
    local parts = {}
    local melee = info.ability == "Melee"
    if melee then info.ability = nil end
    if type(info.killer) == "string" and info.killer ~= "" then
        local by = ", killed by **" .. E(info.killer) .. "**"
        if type(info.ability) == "string" and info.ability ~= "" and info.ability ~= info.killer then
            by = by .. "'s " .. E(info.ability)
        end
        parts[#parts + 1] = by
    elseif type(info.ability) == "string" and info.ability ~= "" then
        parts[#parts + 1] = ", killed by " .. E(info.ability)
    end
    if type(info.amount) == "number" and info.amount > 0 then
        local hit = (melee and "melee, " or "") .. Num(info.amount) .. " damage"
        if info.crit then hit = hit .. ", critical" end
        if type(info.overkill) == "number" and info.overkill > 0 then hit = hit .. ", " .. Num(info.overkill) .. " overkill" end
        parts[#parts + 1] = " (" .. hit .. ")"
    end
    return table.concat(parts) .. "."
end

-- Was this death in PvP? Battlegrounds and arenas always are; in the open
-- world, when the killer is a player (or a player's pet), or has the name of
-- an enemy player seen in the last two minutes.
local function PvPDeath(info)
    if IsInInstance then
        local inInstance, kind = IsInInstance()
        kind = S(kind)
        if S(inInstance) and (kind == "pvp" or kind == "arena") then return "battleground" end
    end
    local g = info.killerGUID
    if type(g) == "string" and (g:sub(1, 7) == "Player-" or g:sub(1, 4) == "Pet-") then return "player" end
    if info.byPlayer then return "player" end
    if type(info.killer) == "string" then
        local base = info.killer:gsub("%-.*$", "")
        local seen = enemyPlayers[info.killer] or enemyPlayers[base]
        if seen and GetTime() - seen < 120 then return "player" end
    end
    return nil
end

On("PLAYER_DEAD", function()
    ns.StatAdd("deaths", 1)
    local zone = (GetRealZoneText and GetRealZoneText()) or ""
    local level = UnitLevel("player")
    -- give the game a moment to build the death recap
    C_Timer.After(1.0, function()
        local info, source = KillingBlow()
        if not info then info, source = Fallback(), source .. ", fallback" end
        local s = ns.CurrentStats()
        if s and type(info.amount) == "number" and info.amount > (s.biggestHitTaken or 0) then
            s.biggestHitTaken = info.amount
        end
        local pvp = PvPDeath(info)
        ns.db.lastDeath = {   -- kept for troubleshooting
            source = source, killer = info.killer, ability = info.ability, amount = info.amount,
            overkill = info.overkill, crit = info.crit, zone = zone, time = time(), pvp = pvp,
        }
        if pvp then ns.StatAdd("pvpDeaths", 1) end
        if pvp == "battleground" then return end   -- battleground/arena deaths aren't posted
        -- the marker holds 255 bytes: drop the least important details if it ever doesn't fit
        local vars
        for _, drop in ipairs({ {}, { overkill = true }, { overkill = true, crit = true },
                                { overkill = true, crit = true, ability = true },
                                { overkill = true, crit = true, ability = true, amount = true } }) do
            vars = { level = level, zone = zone, detail = DeathDetail(info, drop), detailRaw = true }
            if #ns.FormatMessage("death", vars) <= 240 then break end
        end
        ns.Post("death", vars, { delay = 0.1 })
    end)
end)

-------------------------------------------------------------------------------
-- Legacy (Forever) / achievements
-------------------------------------------------------------------------------
On("ACHIEVEMENT_EARNED", function(id)
    id = S(id)
    ns.StatAdd("legacy", 1)
    local name
    if id and GetAchievementInfo then
        local ok, _, n = pcall(GetAchievementInfo, id)
        if ok then name = S(n) end
    end
    ns.Post("legacy", { detail = name or "a Legacy challenge" })
end)

-------------------------------------------------------------------------------
-- PvP: honor level, rank, honor / rank-point currencies, honorable kills
-------------------------------------------------------------------------------
On("HONOR_LEVEL_UPDATE", function(isHigher)
    if S(isHigher) == false then return end
    local lvl = UnitHonorLevel and S(UnitHonorLevel("player"))
    if lvl then
        ns.StatSet("pvpRank", "honor level " .. lvl)
        ns.Post("pvp", { detail = "honor level " .. lvl })
    end
end)

On("PLAYER_PVP_RANK_CHANGED", function()
    local rank = UnitPVPRank and S(UnitPVPRank("player"))
    local name = rank and GetPVPRankInfo and S(GetPVPRankInfo(rank))
    if name then
        ns.StatSet("pvpRank", name)
        ns.Post("pvp", { detail = name })
    end
end)

On("CURRENCY_DISPLAY_UPDATE", function(currencyID, _, change)
    currencyID, change = S(currencyID), tonumber(S(change))
    if not currencyID or not change or change <= 0 then return end
    if not (C_CurrencyInfo and C_CurrencyInfo.GetCurrencyInfo) then return end
    local info = C_CurrencyInfo.GetCurrencyInfo(currencyID)
    local name = info and S(info.name)
    if type(name) ~= "string" then return end
    if name:find("Honor") then
        ns.StatAdd("honor", change)
    elseif name:find("Rank") then
        ns.StatAdd("rankPoints", change)
    end
end)

On("CHAT_MSG_COMBAT_HONOR_GAIN", function(msg)
    msg = S(msg)
    if type(msg) == "string" and msg:lower():find("honorable kill") then ns.StatAdd("hk", 1) end
end)

-------------------------------------------------------------------------------
-- Titles
-------------------------------------------------------------------------------
On("NEW_TITLE_EARNED", function(titleID)
    titleID = S(titleID)
    local name = titleID and GetTitleName and S(GetTitleName(titleID))
    if type(name) == "string" then
        name = strtrim((name:gsub("%%s", "")))
        ns.Post("title", { detail = name })
    end
end)

-------------------------------------------------------------------------------
-- Biggest fight (from the built-in damage meter, read after combat)
-------------------------------------------------------------------------------
On("PLAYER_REGEN_DISABLED", function()
    fightFoes = {}
    NoteFoe("target", 0)
end)

-- The foe: the enemy that took the most damage while you were in combat
-- (as the game reports it for your target and nameplates), plus how many
-- other enemies were involved.
local function FightFoe(foes)
    local best, count = nil, 0
    for _, f in pairs(foes or {}) do
        if f.dmg > 0 then count = count + 1 end
        if not best or f.dmg > best.dmg then best = f end
    end
    if not best then return nil end
    return best.name, math.max(0, count - 1), best.player
end

On("PLAYER_REGEN_ENABLED", function()
    local foes = fightFoes
    fightFoes = nil
    if not (C_DamageMeter and C_DamageMeter.GetCombatSessionFromType) then return end
    C_Timer.After(0.5, function()
        pcall(function()
            local session = C_DamageMeter.GetCombatSessionFromType(1, 0)
            if type(session) ~= "table" then return end
            local total, duration = S(session.totalAmount), S(session.durationSeconds)
            if type(total) == "number" and type(duration) == "number" and total > 0 then
                local foe, others, isPlayer = FightFoe(foes)
                ns.StatBest("bigFight", { value = total, duration = duration,
                                          foe = foe, others = others, foePlayer = isPlayer })
            end
        end)
    end)
end)

-------------------------------------------------------------------------------
-- Startup
-------------------------------------------------------------------------------
On("PLAYER_ENTERING_WORLD", function()
    XPSnapshot()
    playerGUID = S(UnitGUID("player"))
    lastRecapID = NewestRecapID()
    lastMoney = S(GetMoney())
    if not standings then C_Timer.After(3, function() standings = ScanFactions() end) end
end)
