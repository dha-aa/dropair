#!/usr/bin/env node
import path from "path";
import os from "os"
import startQuickShare from "./quickshare/index.js";
import sendFiles from "./quickshare/send.js";
import {exec, spawn} from "child_process"
import {existsSync} from "fs"
import {fileURLToPath} from "url"

const commnd = process.argv[2]
const deaultPath = path.join(os.homedir(),".dropair")
const appPath = path.join(os.homedir(), "Applications", "DropAir.app")


function run(commnd){
    exec(commnd, (error, stdout, stderr) => {
        if (error) {
            console.error(`exec error: ${error}`);
            process.exitCode = 1;
            return;
        }
        if(stderr){
            console.log(stderr)
        }
        if(stdout){
            console.log(stdout)
        }
    })

}


function unistall() {
    console.log("Uninstalling Dropair...");
    console.log(`Removing Dropair from: ${deaultPath}`);
    const removeApp = existsSync(appPath) ? `(pkill -x DropAir; rm -rf "${appPath}") && ` : ""
    run(`${removeApp}cd ${deaultPath} && npm unlink -g && rm -rf ${deaultPath}`)
}

function update() {
    console.log("Updating Dropair...");
    console.log(`Repository: ${deaultPath}`);
    console.log("Pulling the latest changes...");

    const updateApp = existsSync(appPath) ? " && mac/build.sh" : ""
    run(`cd ${deaultPath} && git pull && npm link${updateApp}`)
}

/** Builds the Mac app from the source here and opens it. */
function installApp() {
    if (process.platform !== "darwin") {
        console.log("The app is only for macOS.");
        process.exitCode = 1;
        return;
    }
    spawn(fileURLToPath(new URL("mac/build.sh", import.meta.url)), { stdio: "inherit" })
        .on("exit", (code) => { process.exitCode = code ?? 1 })
}

function help() {
   console.log(`
Usage:

    dropair             Receive files from Android Quick Share into this folder
    dropair send FILE.. Send files to an Android phone
    dropair app         Install the Mac app: menu bar, share menu, no terminal
    dropair --help      Show help
    dropair --uninstall Uninstall dropair
    dropair --update    Update dropair
`)
}



switch(commnd){
    case undefined:
        startQuickShare();
        break;
    case "send":
        sendFiles(process.argv.slice(3));
        break;
    case "app":
        installApp();
        break;
    case "--uninstall":
        unistall();
        break;
    case "--update":
        update();
        break;
    case "--help":
        help();
        break;
    default:
        console.log('Run "dropair --help" for available options.');
        break;
}

